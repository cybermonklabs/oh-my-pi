/**
 * A subagent worker entry whose link runs on the production worker endpoint (subagentWorkerEndpoint), over a port
 * that throws on every send of the reply to a `ping` whose nonce is negative, as a port that can no longer carry
 * frames does. Every other frame is sent unchanged.
 */
import { parentPort } from "node:worker_threads";
import {
	SUBAGENT_WORKER_RETIRE,
	type SubagentMainApi,
	type SubagentWorkerApi,
	type SubagentWorkerInit,
} from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { subagentWorkerEndpoint } from "../../src/thread/subagent-worker-endpoint";

const port = parentPort;
if (!port) throw new Error("the worker reply-loss fixture must run in a worker");

port.on("message", (message: unknown) => {
	if (message === SUBAGENT_WORKER_RETIRE) process.exit(0);
});

const lostCalls = new Set<number>();

/** Remember the id of a `ping` call whose nonce is negative: its reply is the one the port cannot carry. */
function noteLostCall(message: unknown): void {
	if (typeof message !== "object" || message === null || Reflect.get(message, "m") !== "ping") return;
	const args: unknown = Reflect.get(message, "a");
	const id: unknown = Reflect.get(message, "id");
	if (Array.isArray(args) && typeof args[0] === "number" && args[0] < 0 && typeof id === "number") lostCalls.add(id);
}

function isLostReply(frame: RpcFrame): boolean {
	const kind: unknown = Reflect.get(frame, "t");
	const id: unknown = Reflect.get(frame, "id");
	return (kind === "ok" || kind === "err") && typeof id === "number" && lostCalls.has(id);
}

port.once("message", (init: SubagentWorkerInit) => {
	if (init.type !== "subagent-worker-init") throw new Error("expected the subagent worker init message");
	const link = new RpcLink<Pick<SubagentWorkerApi, "boot" | "ping">, SubagentMainApi>(
		subagentWorkerEndpoint({
			post: frame => {
				if (isLostReply(frame)) throw new Error("the port can no longer carry frames");
				port.postMessage(frame);
			},
			listen: receive => {
				const listener = (frame: RpcFrame): void => {
					noteLostCall(frame);
					receive(frame);
				};
				port.on("message", listener);
				return () => port.off("message", listener);
			},
			exit: code => process.exit(code),
		}),
		{ name: "worker reply-loss fixture", sync: { port: init.replyPort, counter: new Int32Array(init.counter) } },
	);
	link.handle("boot", () => {});
	link.handle("ping", nonce => nonce);
	port.postMessage({ type: "subagent-worker-ready" });
});
