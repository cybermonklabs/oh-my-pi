/**
 * Subagent worker entry for `worker-transcript-storage.test.ts`: the link wiring of `subagent-worker-entry` and its
 * default store (a client of main's session storage thread, when main gave the worker a link there), with the
 * identity, agents and async job services, plus a probe service through which the test writes transcripts on this
 * worker's default store, registers a subagent as a spawn does, and asks for the persisted roster as a run here does.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import { AgentRegistry, agentTranscriptStorage } from "../../src/registry/agent-registry";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import "../../src/sdk";
import { ensurePersistedRoster } from "../../src/registry/persisted-agents";
import { RemoteSessionStorage } from "../../src/session/remote-session-storage";
import { defaultSessionStorage, setDefaultSessionStorage } from "../../src/session/session-storage";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";

/** Operations the test drives on the worker. */
export interface WorkerStoreProbe {
	/** The class name of this worker's default store. */
	storeKind(): Promise<string>;
	/** Write `text` at `file` through this worker's default store. */
	write(file: string, text: string): Promise<void>;
	/** Register subagent `id` as a spawn does (`registerIfAvailable`, no expected ref); its status, or none. */
	register(id: string, parentId: string, sessionFile: string): Promise<string | undefined>;
	/**
	 * The persisted roster of the tree `hint` is in, as a run here asks for it: its root, `id`'s ref after it, and
	 * whether this worker reads that ref's transcript through its own default store.
	 */
	roster(
		hint: string,
		id: string,
	): Promise<{ root?: string; status?: string; sessionFile?: string | null; ownStore?: boolean }>;
}

/** Test-only boot globals of the probe service. */
export interface WorkerStoreProbeGlobals {
	ready(probe: WorkerStoreProbe): void;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

const probe: WorkerStoreProbe = {
	storeKind: async () => defaultSessionStorage().constructor.name,
	write: async (file, text) => {
		await defaultSessionStorage().writeText(file, text);
	},
	register: async (id, parentId, sessionFile) => {
		const ref = AgentRegistry.global().registerIfAvailable(
			{ id, displayName: "task", kind: "sub", parentId, session: null, sessionFile, status: "running" },
			null,
		);
		return ref?.status;
	},
	roster: async (hint, id) => {
		const registry = AgentRegistry.global();
		// A run here passes the store its session is on (`agentTranscriptStorage`, a protocol context's storage), which on
		// this worker is the default: a client of main's storage thread.
		const root = await ensurePersistedRoster(registry, hint, defaultSessionStorage());
		const ref = registry.get(id);
		return {
			root,
			status: ref?.status,
			sessionFile: ref?.sessionFile,
			ownStore: ref ? agentTranscriptStorage(ref) === defaultSessionStorage() : undefined,
		};
	},
};

function isProbeGlobals(value: unknown): value is WorkerStoreProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "worker-store-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [
	identityThreadService,
	agentsThreadService,
	asyncJobsThreadService,
	probeService,
];

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;

port.on("message", (message: unknown) => {
	if (!frameHandler) {
		if (!isInit(message)) return;
		setCurrentThreadId(message.threadId);
		// As subagent-worker-entry: this realm's default store is a client of main's storage thread over the
		// worker's own link, before any service can open a session.
		if (message.storage && message.storageCapabilities) {
			setDefaultSessionStorage(
				new RemoteSessionStorage(message.storage, message.storageCapabilities, {
					spool: true,
					onSyncFailure: error => error,
				}),
			);
		}
		const link: WorkerThreadLink = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen: handler => {
					frameHandler = handler;
					return () => {
						frameHandler = undefined;
					};
				},
			},
			{
				name: `${message.threadId}↔main`,
				sync: { port: message.replyPort, counter: new Int32Array(message.counter) },
			},
		);
		for (const service of services) service.installWorker?.(link);
		link.handle("boot", async globals => {
			for (const service of services) await service.boot?.(globals[service.name], link);
		});
		link.handle("ping", nonce => nonce);
		const ready: SubagentWorkerReady = { type: "subagent-worker-ready" };
		port.postMessage(ready);
		return;
	}
	if (isFrame(message)) frameHandler(message);
});
