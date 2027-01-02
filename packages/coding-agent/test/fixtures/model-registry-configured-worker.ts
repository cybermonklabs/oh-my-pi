import { spyOn } from "bun:test";
import { type MessagePort, parentPort } from "node:worker_threads";
import * as modelCache from "@oh-my-pi/pi-catalog/model-cache";
import type { ModelRegistry } from "../../src/config/model-registry";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { authService } from "../../src/thread/services/auth";

/** What a registry offers of one provider: its listings, in order, and a lookup of each id asked. */
export interface RosterAnswers {
	available: string[];
	direct: string[];
	found: (string | undefined)[];
}

/** Worker-side reads on a decoded registry mirror; each crosses to main as an async function. */
export interface ConfiguredMirrorProbe {
	/** Ids of `provider` in `getAvailable()` and `getAvailableForProviders` on the mirror, and `find` of `ids`. */
	rosterAnswers(registry: ModelRegistry, provider: string, ids: readonly string[]): Promise<RosterAnswers>;
	/** Runs the mirror's catalog prewarm and returns the name of each stored list it opened meanwhile. */
	prewarmReads(registry: ModelRegistry): Promise<string[]>;
	/** The name of each stored list this worker has opened since it started, its mirrors' constructions included. */
	storedReads(): Promise<string[]>;
}

function isTestGlobals(value: unknown): value is { ready(probe: ConfiguredMirrorProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

// Installed before any mirror exists, so a read during a mirror's construction is recorded too.
const singleReads = spyOn(modelCache, "readModelCache");
const batchReads = spyOn(modelCache, "readModelCaches");

/**
 * The stored list names this worker asked either reader for after the first `single` calls of `readModelCache`
 * and the first `batch` calls of `readModelCaches`, each reader's in call order.
 */
function listsSince(single: number, batch: number): string[] {
	return [
		...singleReads.mock.calls.slice(single).map(call => String(call[0])),
		...batchReads.mock.calls.slice(batch).flatMap(call => [...call[0]].map(String)),
	];
}

const probe: ConfiguredMirrorProbe = {
	rosterAnswers: async (registry, provider, ids) => ({
		available: registry
			.getAvailable()
			.filter(model => model.provider === provider)
			.map(model => model.id),
		direct: registry
			.getAvailableForProviders(new Set([provider]))
			.filter(model => model.provider === provider)
			.map(model => model.id),
		found: ids.map(id => registry.find(provider, id)?.id),
	}),
	prewarmReads: async registry => {
		const single = singleReads.mock.calls.length;
		const batch = batchReads.mock.calls.length;
		await registry.prewarmCatalog();
		return listsSince(single, batch);
	},
	storedReads: async () => listsSince(0, 0),
};

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "model-registry-configured-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	authService.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await authService.boot?.(globals[authService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("model registry configured fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
