import { type MessagePort, parentPort } from "node:worker_threads";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { pauseThreadService } from "../../src/thread/services/pause";
import { pauseHeldFetch } from "../../src/tools/pause-held-fetch";

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface PauseWorkerProbe {
	/** Whether this thread's own gate is engaged. */
	paused(): Promise<boolean> | boolean;
	/** Sends a tool's request to `url` from this thread; resolves with the answer's status. */
	send(url: string): Promise<number>;
}

function isTestGlobals(value: unknown): value is { ready(probe: PauseWorkerProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const model = getBundledModel("deepinfra", "hexgrad/Kokoro-82M");
if (!model) throw new Error("Missing bundled test model: deepinfra/hexgrad/Kokoro-82M");
const heldFetch = pauseHeldFetch(fetch, model);

const probe: PauseWorkerProbe = {
	paused: () => agentPauseGate.paused,
	send: async url => (await heldFetch(url, { method: "POST" })).status,
};

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "pause-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await pauseThreadService.boot?.(globals[pauseThreadService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("pause fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
