import { parentPort } from "node:worker_threads";
import type { SubagentWorkerInit, SubagentWorkerReady } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ReportMainApi, ReportWorkerApi } from "./subagent-worker-retirement.test";

if (!parentPort) throw new Error("Expected a parent port");
const port = parentPort;
port.once("message", (init: SubagentWorkerInit) => {
	let holding = false;
	const link = new RpcLink<ReportWorkerApi, ReportMainApi>(
		{
			send: frame => port.postMessage(frame),
			listen: receive => {
				const onFrame = (frame: RpcFrame | "subagent-worker-retire") => {
					if (frame === "subagent-worker-retire") {
						if (!holding) process.exit(0);
						return;
					}
					receive(frame);
				};
				port.on("message", onFrame);
				return () => port.off("message", onFrame);
			},
		},
		{ name: `${init.threadId}↔main` },
	);
	link.handle("boot", () => {});
	link.handle("ping", nonce => nonce);
	link.handle("hold", async buffer => {
		holding = true;
		await Atomics.waitAsync(new Int32Array(buffer), 0, 0).value;
		process.exit(0);
	});
	link.handle("run", (buffer, postReport) => {
		if (postReport) {
			// The reply is posted by the link in a microtask after the handler returns.
			queueMicrotask(() =>
				queueMicrotask(() => {
					link.notify("report", "final report");
					const gate = new Int32Array(buffer);
					Atomics.store(gate, 0, 1);
					Atomics.notify(gate, 0);
				}),
			);
		}
		return "run finished";
	});
	port.postMessage({ type: "subagent-worker-ready" } satisfies SubagentWorkerReady);
});
