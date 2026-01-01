/**
 * Main's job manager in a worker thread, for the rows of `test/task/wake-owner-rebind.test.ts` that run over a
 * subagent worker's job manager. The test's thread plays the subagent worker: it reaches this thread's
 * {@link AsyncJobManager} as `asyncJobsThreadService` serves it to a worker, by reference and with `callSync`, so
 * its sessions hold a `RemoteAsyncJobManager` as a worker's sessions do.
 */
import { type MessagePort, parentPort } from "node:worker_threads";
import { AsyncJobManager, type AsyncJobManagerApi } from "../../src/async/job-manager";
import { IrcBus, type IrcBusApi } from "../../src/irc/bus";
import type { MainThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";
import { IRC_BUS_KIND, type IrcBusProtocol } from "../../src/thread/services/agents-protocol";
import { RemoteIrcBus } from "../../src/thread/services/agents-remote";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";

/** What the test's thread asks this worker for. */
export type JobManagerHostApi = {
	/** This thread's job manager, as a proxy the test's thread reads with `callSync`. */
	manager: RpcMethod<[], AsyncJobManagerApi>;
	/**
	 * Take the test thread's bus as this thread's own, as a worker takes main's. The manager tells an owner there
	 * that its report was lost, and the owner's name is registered on that thread.
	 */
	useBus: RpcMethod<[bus: IrcBusApi], void>;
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
	link.importClass<RemoteIrcBus, IrcBusProtocol>(IRC_BUS_KIND, remote => new RemoteIrcBus(remote));
	link.handle("useBus", bus => {
		IrcBus.installGlobal(bus);
	});
	port.postMessage({ ready: true });
});
