import { parentPort } from "node:worker_threads";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (stage: "ready" | "boot" | "probe") => {
	if (stage === "ready") throw new Error("fixture crashed before ready");
	port.once("message", () => {
		const link = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen(handler) {
					const listener = (frame: RpcFrame | "exit"): void => {
						if (frame === "exit") process.exit(28);
						handler(frame);
					};
					port.on("message", listener);
					return () => port.off("message", listener);
				},
			},
			{ name: "service-worker-death" },
		);
		link.handle("boot", () => {
			if (stage === "boot") process.exit(27);
		});
		port.postMessage({ ready: true });
	});
});
