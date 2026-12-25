/**
 * Worker fixture for `history://` and `agent://` reads across threads: the
 * identity and agents services over a real link, so this worker's registry
 * is a proxy of main's and each registry read is a call to main, and a
 * probe that reads an internal URL here.
 */
import { type MessagePort, parentPort } from "node:worker_threads";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import "../../src/sdk";
import { InternalUrlRouter } from "../../src/internal-urls/router";
import { FileSessionStorage } from "../../src/session/session-storage";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface UrlReadProbe {
	/** `url` read here for the caller session file `sessionFile`: its source, text and notes, or its error. */
	read(
		url: string,
		sessionFile: string,
	): Promise<{ source?: string; content?: string; notes?: string[]; error?: string }>;
}

function isTestGlobals(value: unknown): value is { ready(probe: UrlReadProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probe: UrlReadProbe = {
	async read(url, sessionFile) {
		try {
			const resource = await InternalUrlRouter.instance().resolve(url, {
				sessionFile,
				storage: new FileSessionStorage(),
			});
			return { source: resource.sourcePath, content: resource.content, notes: resource.notes };
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	},
};

const services: readonly ThreadService[] = [identityThreadService, agentsThreadService];
const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");
port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "url-read-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	for (const service of services) service.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		for (const service of services) await service.boot?.(globals[service.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("url read fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
