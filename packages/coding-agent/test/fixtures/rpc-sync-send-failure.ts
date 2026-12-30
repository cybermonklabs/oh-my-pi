import { MessagePort } from "node:worker_threads";
import type { SubagentMainApi } from "../../src/thread/protocol";
import type { RpcLink } from "../../src/thread/rpc";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { SyncSendProbeApi } from "./rpc-sync-send-failure-worker";

const worker = new SubagentWorker({
	entry: new URL("./rpc-sync-send-failure-worker.ts", import.meta.url),
	services: [],
});
const release = worker.retain();
try {
	await worker.ready;
	const link = worker.link as unknown as RpcLink<SubagentMainApi, SyncSendProbeApi>;
	const counter = new Int32Array(await link.call("readCounter"));
	const originalPost = MessagePort.prototype.postMessage;
	const healthyNonce = 17;
	let replyPort: MessagePort | undefined;
	let failReplies = false;
	const attempts: boolean[] = [];
	const mainUncaught: string[] = [];
	const onUncaught = (error: Error): void => {
		mainUncaught.push(error.message);
	};
	process.on("uncaughtException", onUncaught);
	MessagePort.prototype.postMessage = function (this: MessagePort, message, transfer) {
		if (typeof message === "object" && message !== null && typeof Reflect.get(message, "id") === "number") {
			const ok: unknown = Reflect.get(message, "ok");
			if (!failReplies && ok === true && Reflect.get(message, "v") === healthyNonce) {
				replyPort = this;
			}
			if (failReplies && this === replyPort && typeof ok === "boolean") {
				attempts.push(ok);
				throw new Error("permanent sync reply port failure");
			}
		}
		Reflect.apply(originalPost, this, [message, transfer]);
	};
	try {
		const healthy = await link.call("probe", healthyNonce);
		const before = Atomics.load(counter, 0);
		if (!replyPort || healthy.value !== healthyNonce || before !== 1) {
			throw new Error(
				`healthy sync call did not identify the reply port and counter: ${JSON.stringify({ healthy, before })}`,
			);
		}
		failReplies = true;
		const failed = await link.call("probe", 42);
		await Bun.sleep(0);
		console.log(
			JSON.stringify({ counter: Atomics.load(counter, 0) - before, attempts, healthy, failed, mainUncaught }),
		);
	} finally {
		MessagePort.prototype.postMessage = originalPost;
		process.off("uncaughtException", onUncaught);
	}
} finally {
	worker.terminate();
	release();
}
