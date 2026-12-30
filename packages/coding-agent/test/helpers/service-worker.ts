import { MessageChannel } from "node:worker_threads";
import type { MainThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService, WorkerPeer } from "../../src/thread/services";
import { isSubagentWorkerLog, receiveWorkerLog } from "../../src/thread/worker-log";
import { Cleanups, runEach } from "./cleanup";

/** A booted fixture worker running the services under test, linked to this (main) thread. */
export interface ServiceWorker<Probe> {
	readonly worker: Worker;
	readonly peer: WorkerPeer;
	/** What the fixture handed to its `test.ready` boot global. */
	readonly probe: Probe;
	/** Close the link, run the service exit hooks, and terminate the worker. */
	stop(): Promise<void>;
}

/**
 * Spawn the fixture at `url` (which hand-builds the worker link, installs
 * `services`, and calls `globals.test.ready(probe)` from `boot`), then install
 * the main halves of `services` and boot it as worker `w1`. `testGlobals` join
 * `ready` in the `test` boot global, for a fixture that reads more from it.
 */
export async function startServiceWorker<Probe>(
	url: URL,
	services: ThreadService[],
	testGlobals: Record<string, unknown> = {},
): Promise<ServiceWorker<Probe>> {
	const cleanups = new Cleanups();
	const startupListeners = new AbortController();
	const startupOptions = { signal: startupListeners.signal };
	let reason = "test done";
	try {
		const worker = new Worker(url.href, { type: "module" });
		cleanups.add(() => worker.terminate());
		let stage = "ready";
		const { promise: died, reject: rejectStartup } = Promise.withResolvers<never>();
		worker.addEventListener(
			"error",
			event => {
				event.preventDefault();
				const detail = event.error instanceof Error ? event.error.message : event.message;
				rejectStartup(
					new Error(`Fixture worker crashed while waiting for ${stage}: ${detail}`, { cause: event.error }),
				);
			},
			startupOptions,
		);
		worker.addEventListener(
			"close",
			event => rejectStartup(new Error(`Fixture worker exited while waiting for ${stage}: code ${event.code}`)),
			startupOptions,
		);
		worker.addEventListener("message", (event: MessageEvent) => {
			if (isSubagentWorkerLog(event.data)) receiveWorkerLog("w1", event.data);
		});
		const channel = new MessageChannel();
		cleanups.add(() => channel.port2.close());
		cleanups.add(() => channel.port1.close());
		const counter = new SharedArrayBuffer(4);
		const { promise: ready, resolve: onReady } = Promise.withResolvers<void>();
		worker.addEventListener(
			"message",
			event => {
				if (event.data?.ready) onReady();
			},
			startupOptions,
		);
		worker.postMessage({ sync: channel.port2, counter }, [channel.port2]);
		await Promise.race([ready, died]);
		const link: MainThreadLink = new RpcLink(
			{
				send: frame => worker.postMessage(frame),
				listen: handler => {
					const listener = (event: MessageEvent<RpcFrame>): void => {
						if (!isSubagentWorkerLog(event.data)) handler(event.data);
					};
					worker.addEventListener("message", listener);
					return () => worker.removeEventListener("message", listener);
				},
			},
			{ name: "main↔fixture", syncReplies: { port: channel.port1, counter: new Int32Array(counter) } },
		);
		const peer: WorkerPeer = { threadId: "w1", link };
		const installing: ThreadService[] = [];
		cleanups.add(() =>
			runEach([() => link.close(reason), ...installing.map(service => () => service.onWorkerExit?.(peer, reason))]),
		);
		link.handle("ping", nonce => nonce);
		for (const service of services) {
			installing.push(service);
			service.installMain?.(peer);
		}
		const { promise: probed, resolve: onProbe } = Promise.withResolvers<Probe>();
		const globals: Record<string, unknown> = { test: { ...testGlobals, ready: (probe: Probe) => onProbe(probe) } };
		for (const service of services) globals[service.name] = service.globals?.(peer);
		stage = "boot";
		await Promise.race([link.call("boot", globals), died]);
		stage = "probe";
		const probe = await Promise.race([probed, died]);
		startupListeners.abort();
		return { worker, peer, probe, stop: () => cleanups.run() };
	} catch (error) {
		startupListeners.abort();
		reason = "test startup failed";
		// A cleanup failure must leave the original startup error visible.
		await cleanups.run().catch(() => {});
		throw error;
	}
}
