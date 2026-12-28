/**
 * Main's job manager in a worker thread, for the rows of `test/task/wake-owner-rebind.test.ts` that run over a
 * subagent worker's job manager. The test's thread plays the subagent worker: it reaches this thread's
 * {@link AsyncJobManager} as `asyncJobsThreadService` serves it to a worker, by reference and with `callSync`, so
 * its sessions hold a `RemoteAsyncJobManager` as a worker's sessions do.
 */
import { type MessagePort, parentPort } from "node:worker_threads";
import { AsyncJobManager, type AsyncJobManagerApi } from "../../src/async/job-manager";
import type { MainThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";

/** What the test's thread asks this worker for. */
export type JobManagerHostApi = {
	/** This thread's job manager, as a proxy the test's thread reads with `callSync`. */
	manager: RpcMethod<[], AsyncJobManagerApi>;
};

const port = parentPort;
if (!port) throw new Error("remote-job-manager-host must run in a worker");

port.once("message", (init: { channel: MessagePort; counter: SharedArrayBuffer }) => {
	const link = new RpcLink<JobManagerHostApi, Record<string, never>>(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "remote-job-manager-host", syncReplies: { port: init.channel, counter: new Int32Array(init.counter) } },
	);
	asyncJobsThreadService.installMain?.({ threadId: "w1", link: link as unknown as MainThreadLink });
	const manager = new AsyncJobManager({});
	link.handle("manager", () => manager);
	port.postMessage({ ready: true });
});
