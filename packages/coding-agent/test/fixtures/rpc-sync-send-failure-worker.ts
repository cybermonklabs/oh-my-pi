import { parentPort, receiveMessageOnPort } from "node:worker_threads";
import type { SubagentMainApi, SubagentWorkerApi, SubagentWorkerInit } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";

interface ProbeResult {
	value: number | null;
	errorName: string | null;
	queuedReply: boolean;
	uncaught: string[];
}

export type SyncSendProbeApi = Pick<SubagentWorkerApi, "boot"> & {
	readCounter: RpcMethod<[], SharedArrayBuffer>;
	probe: RpcMethod<[nonce: number], ProbeResult>;
};

const port = parentPort;
if (!port) throw new Error("sync send fixture must run in a worker");

const uncaught: string[] = [];
process.on("uncaughtException", error => uncaught.push(error.message));

port.once("message", (init: SubagentWorkerInit) => {
	if (init.type !== "subagent-worker-init") throw new Error("expected the subagent worker init message");
	const { replyPort, counter } = init;
	const link = new RpcLink<SyncSendProbeApi, SubagentMainApi>(
		{
			send: frame => port.postMessage(frame),
			listen: receive => {
				const listener = (frame: RpcFrame): void => receive(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "sync send fixture", sync: { port: replyPort, counter: new Int32Array(counter) }, syncTimeoutMs: 250 },
	);
	link.handle("boot", () => {});
	link.handle("readCounter", () => counter);
	link.handle("probe", async nonce => {
		let value: number | null = null;
		let errorName: string | null = null;
		try {
			value = link.callSync("ping", nonce);
		} catch (error) {
			errorName = error instanceof Error ? error.name : String(error);
		}
		// Give the worker event loop a turn to report an uncaught exception before taking the snapshot.
		await Bun.sleep(0);
		return { value, errorName, queuedReply: receiveMessageOnPort(replyPort) !== undefined, uncaught: [...uncaught] };
	});
	port.postMessage({ type: "subagent-worker-ready" });
});
