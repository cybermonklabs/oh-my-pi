import { type MessagePort, parentPort } from "node:worker_threads";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { authService } from "../../src/thread/services/auth";

/** One turn's credential reads on the worker, in a walk's order. */
export interface RevisionTurn {
	/** The worker storage's revision before the reads. */
	before: number;
	/** Its revision after them. */
	after: number;
	/** `keys.source(provider)?.kind` of each provider. */
	sources: Array<string | undefined>;
}

/** Worker-side operations the test drives over the worker's `AuthStorage`. */
export interface RevisionProbe {
	/** The revision, `keys.source` and `keys.keyless` of each provider, then the revision again. */
	turn(providers: string[]): Promise<RevisionTurn>;
	/** Set (or, with no key, remove) a runtime key here; the revision just before and just after, in one task. */
	runtimeKey(provider: string, apiKey: string | undefined): Promise<{ before: number; after: number }>;
}

/** Test-only boot globals next to the services' own. */
export interface RevisionTestGlobals {
	storage: AuthStorage;
	ready(probe: RevisionProbe): void;
}

function isTestGlobals(value: unknown): value is RevisionTestGlobals {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "storage") instanceof AuthStorage &&
		typeof Reflect.get(value, "ready") === "function"
	);
}

function buildProbe(storage: AuthStorage): RevisionProbe {
	return {
		turn: async providers => {
			const before = storage.revision;
			const sources = providers.map(provider => {
				storage.keys.keyless(provider);
				return storage.keys.source(provider)?.kind;
			});
			return { before, after: storage.revision, sources };
		},
		runtimeKey: async (provider, apiKey) => {
			const before = storage.revision;
			if (apiKey === undefined) storage.keys.removeRuntime(provider);
			else storage.keys.setRuntime(provider, apiKey);
			return { before, after: storage.revision };
		},
	};
}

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
		{ name: "auth-revision-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	authService.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await authService.boot?.(globals[authService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("auth revision fixture: missing test globals");
		await test.ready(buildProbe(test.storage));
	});
	port.postMessage({ ready: true });
});
