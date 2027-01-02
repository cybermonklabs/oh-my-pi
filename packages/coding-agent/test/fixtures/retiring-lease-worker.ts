import { parentPort, workerData } from "node:worker_threads";
import { claimLease } from "../../src/session/lease-client";
import "../../src/thread/subagent-worker-entry";

const { profile, key, closedDelayMs } = workerData as { profile: string; key: string; closedDelayMs: number };
const NativeWorker = globalThis.Worker;
let bridges = 0;
globalThis.Worker = new Proxy(NativeWorker, {
	construct(target, args) {
		const bridge: Worker = Reflect.construct(target, args);
		if (++bridges !== 1) return bridge;
		const listen = bridge.addEventListener.bind(bridge) as (
			type: string,
			handler: unknown,
			options?: unknown,
		) => void;
		Object.assign(bridge, {
			addEventListener(type: string, handler: unknown, options?: unknown) {
				if (type !== "message" || typeof handler !== "function") return listen(type, handler, options);
				listen(
					type,
					(event: MessageEvent) => {
						if (event.data?.type === "closed") setTimeout(() => handler.call(bridge, event), closedDelayMs);
						else handler.call(bridge, event);
					},
					options,
				);
			},
		});
		return bridge;
	},
});

if (!claimLease(profile, key, { share: true, managed: true })) throw new Error("the daemon refused the worker's claim");
parentPort!.postMessage("claimed");
