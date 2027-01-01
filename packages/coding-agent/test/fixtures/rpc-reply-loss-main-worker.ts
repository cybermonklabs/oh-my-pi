import { parentPort } from "node:worker_threads";
import {
	SUBAGENT_WORKER_RETIRE,
	type SubagentMainApi,
	type SubagentWorkerApi,
	type SubagentWorkerInit,
} from "../../src/thread/protocol";
import { type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";

export type MainReplyLossApi = Pick<SubagentWorkerApi, "boot"> & {
	/** Call main's `ping` asynchronously and answer with its reply. */
	askMain: RpcMethod<[nonce: number], number>;
};

const port = parentPort;
if (!port) throw new Error("the main reply-loss fixture must run in a worker");

port.on("message", (message: unknown) => {
	if (message === SUBAGENT_WORKER_RETIRE) process.exit(0);
});

port.once("message", (init: SubagentWorkerInit) => {
	if (init.type !== "subagent-worker-init") throw new Error("expected the subagent worker init message");
	const link = new RpcLink<MainReplyLossApi, SubagentMainApi>(
		{
			send: frame => port.postMessage(frame),
			listen: receive => {
				const listener = (frame: RpcFrame): void => receive(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "main reply-loss fixture", sync: { port: init.replyPort, counter: new Int32Array(init.counter) } },
	);
	link.handle("boot", () => {});
	link.handle("askMain", nonce => link.call("ping", nonce));
	port.postMessage({ type: "subagent-worker-ready" });
});
