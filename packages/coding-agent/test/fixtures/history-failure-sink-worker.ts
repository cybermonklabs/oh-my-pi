/**
 * Subagent worker entry for the worker history-failure sink test: the real link wiring of `subagent-worker-entry`
 * with the identity and agents services, plus a probe whose session manager, homed here, throws a guard failure that
 * no route delivers, and counts what this thread writes to stderr about it.
 */
import { MessagePort, parentPort } from "node:worker_threads";
// Load the session layer first: it closes the services import cycle in the order the app uses.
import { type HistoryFailureKind, meetHistoryFailure, openFromCut } from "../helpers/history-failure";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";

/** What the probe answers of one failure it met and left undelivered. */
export interface UndeliveredFailure {
	name: string;
	message: string;
	/** Writes this thread made to stderr that name the failure. */
	stderrWrites: number;
}

export interface HistorySinkProbe {
	/** Opens `file` from its cut here, meets `kind`'s failure, swallows it and closes the manager, which flushes it. */
	failUndelivered(kind: HistoryFailureKind, file: string, dir: string): Promise<UndeliveredFailure>;
}

export interface HistorySinkProbeGlobals {
	ready(probe: HistorySinkProbe): void;
}

const port = parentPort;
if (!port) throw new Error("history-failure-sink-worker must run as a worker thread");

const probe: HistorySinkProbe = {
	async failUndelivered(kind, file, dir) {
		const opened = await openFromCut(file, dir);
		const error = meetHistoryFailure(kind, opened);
		let stderrWrites = 0;
		const write = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
			if (String(chunk).includes(error.message)) stderrWrites++;
			return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
		}) as typeof process.stderr.write;
		try {
			await opened.manager.close();
		} finally {
			process.stderr.write = write;
		}
		return { name: error.name, message: error.message, stderrWrites };
	},
};

function isProbeGlobals(value: unknown): value is HistorySinkProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "history-sink-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [identityThreadService, agentsThreadService, probeService];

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
