/**
 * Subagent host worker bootstrap.
 *
 * Loaded inside a Bun worker spawned by `SubagentWorker` (`./subagent-worker`),
 * either through the CLI host selector (`__omp_worker_subagent`, which installs
 * a buffering inbox before importing this module) or directly as a module URL
 * (tests, SDK embedding). The first message is the raw
 * {@link SubagentWorkerInit}. A retirement command ends the worker so Bun can deliver frames it already posted.
 *
 * Its first import routes every log record to main (`./worker-log-install`)
 * before the rest of its graph evaluates. Like the CLI's network bootstrap, it
 * then installs PI_PROXY handling on this realm's `globalThis.fetch` (each
 * worker realm has its own), before any service can make a request.
 *
 * This module only wires the link: thread identity, every service's worker
 * hooks, and the `boot`/`ping` handlers. It deliberately performs no
 * process-level side effects (title or signal hooks): the process belongs to
 * the main thread. The worker's own exit keeps the records of the sessions it
 * runs whose entries the store has not taken, in the folder main names in the
 * init, and main's exit can ask for them first (`../session/unsent-exit-records`).
 */
import "./worker-log-install";
import { MessagePort, parentPort } from "node:worker_threads";
import { installGlobalProxyFetch } from "@oh-my-pi/pi-ai/utils/proxy";
import { logger } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { captureCpuProfile } from "../debug/profiler";
import { SessionManager } from "../session/session-manager";
import { keepUnsentRecordsForMain, keepUnsentRecordsNow } from "../session/unsent-exit-records";
import { isThreadId, setCurrentThreadId } from "./identity";
import {
	SUBAGENT_WORKER_KEEP_UNSENT,
	SUBAGENT_WORKER_RETIRE,
	type SubagentWorkerInit,
	type SubagentWorkerKeepUnsent,
	type SubagentWorkerReady,
	type WorkerThreadLink,
} from "./protocol";
import { type RpcFrame, RpcLink } from "./rpc";
import { THREAD_SERVICES } from "./services/index";
import { warmUpSubagentWorker } from "./worker-warm-up";

// Extensions can temporarily replace process.exit while the worker is serving messages.
const exitWorker = process.exit.bind(process);

installGlobalProxyFetch();

if (!parentPort) throw new Error("subagent-worker-entry: missing parentPort");
const port = parentPort;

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

function isKeepUnsent(value: unknown): value is SubagentWorkerKeepUnsent {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === SUBAGENT_WORKER_KEEP_UNSENT &&
		typeof Reflect.get(value, "deadline") === "number"
	);
}

// Log, then let Bun's default handling end the worker; the main side observes
// the exit, closes the link, and fails every agent homed here.
globalThis.addEventListener("error", event => {
	logger.error("Uncaught error in subagent worker", {
		err: event instanceof ErrorEvent ? (event.error ?? event.message) : event,
	});
});
globalThis.addEventListener("unhandledrejection", event => {
	logger.error("Unhandled rejection in subagent worker", { err: Reflect.get(event, "reason") });
});

let frameHandler: ((frame: RpcFrame) => void) | undefined;
let started = false;

function start(init: SubagentWorkerInit): void {
	setCurrentThreadId(init.threadId);
	if (init.unsentRecords) {
		keepUnsentRecordsForMain(init.unsentRecords);
		SessionManager.keepUnsentAtExit(init.unsentRecords.dir);
	}
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				frameHandler = handler;
				return () => {
					if (frameHandler === handler) frameHandler = undefined;
				};
			},
		},
		{ name: `${init.threadId}↔main`, sync: { port: init.replyPort, counter: new Int32Array(init.counter) } },
	);
	for (const service of THREAD_SERVICES) service.installWorker?.(link);
	link.handle("boot", async globals => {
		for (const service of THREAD_SERVICES) await service.boot?.(globals[service.name], link);
	});
	link.handle("ping", nonce => link.callSync("ping", nonce));
	link.handle("warmUp", options => warmUpSubagentWorker(options));
	link.handle("debugProfile", seconds => captureCpuProfile(seconds));
	const ready: SubagentWorkerReady = { type: "subagent-worker-ready" };
	port.postMessage(ready);
}

function dispatch(message: unknown): void {
	if (message === SUBAGENT_WORKER_RETIRE) exitWorker(0);
	if (isKeepUnsent(message)) {
		keepUnsentRecordsNow(message.deadline);
		return;
	}
	if (!started) {
		if (!isInit(message)) {
			logger.warn("Subagent worker dropped a message received before init");
			return;
		}
		started = true;
		start(message);
		return;
	}
	if (!isFrame(message)) {
		logger.warn("Subagent worker dropped a non-RPC message");
		return;
	}
	if (frameHandler) frameHandler(message);
}

// The CLI host buffered pre-spawn messages (it imports this module
// dynamically); loaded directly, this synchronous listener wins Bun's flush.
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(dispatch);
else port.on("message", dispatch);
