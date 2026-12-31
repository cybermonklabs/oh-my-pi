import { describe, expect, it } from "bun:test";
import type { RegistryEvent } from "../../src/registry/agent-registry";
import type { RemoteObject } from "../../src/thread/rpc";
import type { AgentRegistryProtocol } from "../../src/thread/services/agents-protocol";
import { RemoteAgentRegistry } from "../../src/thread/services/agents-remote";
import type {
	AsyncJobManagerProtocol,
	WireJobRun,
	WireRunContext,
} from "../../src/thread/services/async-jobs-protocol";
import { RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import { PeerCleanups, trackWorkerSubscription } from "../../src/thread/services/support";

/** A listener-holding `off` that is only reachable through the returned WeakRef and `track`'s result. */
function subscribe(track: (off: () => void) => () => void): { unsubscribe: () => void; listener: WeakRef<object> } {
	const listener = { onEvent: () => {} };
	const calls: unknown[] = [];
	const unsubscribe = track(() => calls.push(listener));
	return { unsubscribe, listener: new WeakRef(listener) };
}

describe("worker subscriptions on main", () => {
	it("forget their listener once unsubscribed, though the worker still holds the unsubscribe", () => {
		const subscriptions = new Set<() => void>();
		const tracked = subscribe(off => trackWorkerSubscription(subscriptions, off));
		Bun.gc(true);
		expect(tracked.listener.deref()).toBeDefined();
		tracked.unsubscribe();
		expect(subscriptions.size).toBe(0);
		Bun.gc(true);
		// A held unsubscribe that kept its listener would pin the worker's listener scope through the link.
		expect(tracked.listener.deref()).toBeUndefined();
	});

	it("do the same through PeerCleanups, and run each cleanup once", () => {
		const cleanups = new PeerCleanups("test");
		let runs = 0;
		const tracked = subscribe(off =>
			cleanups.track("w1", () => {
				runs++;
				off();
			}),
		);
		tracked.unsubscribe();
		tracked.unsubscribe();
		cleanups.release("w1");
		expect(runs).toBe(1);
		Bun.gc(true);
		expect(tracked.listener.deref()).toBeUndefined();
	});
});

describe("a worker's agent registry proxy", () => {
	it("keeps no listener whose subscription to main threw", () => {
		let forward: ((event: RegistryEvent) => void) | undefined;
		let refuse = true;
		const remote = {
			id: 1,
			call: async () => undefined,
			callSync: (method: string, ...args: unknown[]) => {
				if (method !== "subscribe") throw new Error(`unexpected call ${method}`);
				// A sync call to main that gets no reply in time, as `RpcTimeoutError` reports it.
				if (refuse) throw new Error("Sync RPC subscribe got no reply");
				forward = args[0] as (event: RegistryEvent) => void;
				return () => {
					forward = undefined;
				};
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AgentRegistryProtocol>;
		const registry = new RemoteAgentRegistry(remote);
		const heard: string[] = [];

		expect(() => registry.onChange(() => heard.push("failed"))).toThrow("got no reply");
		refuse = false;
		const unsubscribe = registry.onChange(() => heard.push("later"));
		forward?.({ type: "removed", ref: { id: "Alpha" } } as unknown as RegistryEvent);

		// Only the listener whose add succeeded hears the event, and removing it closes the subscription.
		expect(heard).toEqual(["later"]);
		unsubscribe();
		expect(forward).toBeUndefined();
	});
});

describe("a worker's job manager proxy", () => {
	it("finishes a job whose progress request to main rejects", async () => {
		let wired: WireJobRun | undefined;
		const remote = {
			id: 1,
			call: async () => undefined,
			callSync: (method: string, ...args: unknown[]) => {
				if (method !== "register") throw new Error(`unexpected call ${method}`);
				wired = args[2] as WireJobRun;
				return { id: "Alpha", generation: 1 };
			},
			notify: () => undefined,
		} as unknown as RemoteObject<AsyncJobManagerProtocol>;
		const manager = new RemoteAsyncJobManager(remote);
		const steps: string[] = [];
		manager.register("task", "Alpha", async ({ reportProgress }) => {
			// A job body awaits its report before its work's result, as the task tool's does.
			await reportProgress("Running background task Alpha...");
			steps.push("after the report");
			return "Alpha output.";
		});
		const context: WireRunContext = {
			jobId: "Alpha",
			signal: new AbortController().signal,
			// The request fails before main's guarded callback runs, as one whose snapshot the link cannot encode.
			reportProgress: async () => {
				throw new DOMException("progress snapshot could not be cloned", "DataCloneError");
			},
			markRunning: async () => undefined,
		};

		expect(await wired?.(context)).toBe("Alpha output.");
		expect(steps).toEqual(["after the report"]);
	});
});
