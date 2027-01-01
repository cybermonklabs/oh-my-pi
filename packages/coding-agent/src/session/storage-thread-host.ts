/**
 * Main's side of the session storage thread (`./storage-thread-entry`).
 *
 * - {@link startSessionStorageThread} starts the thread, waits for its store to open, and returns main's client
 *   (`./remote-session-storage`), which main installs as its default store.
 * - {@link StorageThreadHost.clientEnds} makes a direct `MessageChannel` and sync reply channel for one more client (a
 *   subagent worker) and hands the storage thread its ends, so the worker's storage traffic never passes through
 *   main's event loop; {@link StorageThreadHost.clientClosed} tells the thread the worker is gone, and the thread gives
 *   back what that client took.
 * - Death watch (R-death): the thread's `error` or `close` outside an orderly stop, a client's sync call that met the
 *   death word or whose missed deadline the thread then answered no liveness probe for, or a worker's report of
 *   either, writes one fatal record naming the storage thread and the reason, sets the death word (every client's
 *   sync wait reads it), and ends the process non-zero through postmortem. A missed deadline alone is latency: that
 *   call fails to its own caller (`../thread/rpc`) and every other client goes on.
 * - Exit coordinator (R-exit): one awaited postmortem callback after the others (the modes' teardowns): it ends the
 *   subagent workers, then asks the thread to write their spooled entries, to drain and to release every held claim,
 *   each within a bound, logs what it could not confirm, and ends the thread.
 */
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_STORAGE_WORKER_ARG } from "../cli/worker-selectors";
import { isSubagentWorkerLog, receiveWorkerLog } from "../thread/worker-log";
import { RemoteSessionStorage } from "./remote-session-storage";
import { reviveThreadError } from "./storage-thread-errors";
import type {
	StorageCapabilities,
	StorageClientClosed,
	StorageClientEnds,
	StorageServerEnds,
	StorageThreadInit,
	StorageThreadOpenOptions,
	StorageThreadReady,
} from "./storage-thread-protocol";

/** One bound for all the exit coordinator's steps together: the store's drain, then its release of held claims. */
export const STORAGE_EXIT_BOUND_MS = 10_000;

/** How long past {@link STORAGE_EXIT_BOUND_MS} main's exit hold waits for the thread's outcome to arrive. */
export const STORAGE_EXIT_REPORT_MS = 2_000;

/** A storage thread that died, or a sync call to it that met the death word or its deadline with no sign of life. */
export class SessionStorageThreadDeadError extends Error {
	constructor(reason: string) {
		super(
			`The session storage thread is dead (${reason}); the process ends, as it would had its main thread crashed.`,
		);
		this.name = "SessionStorageThreadDeadError";
	}
}

let activeHost: StorageThreadHost | undefined;
let disposeWorkers: (() => void) | undefined;

/** The running storage thread's host, if this process started one. */
export function storageThreadHost(): StorageThreadHost | undefined {
	return activeHost;
}

/** The subagent worker pool registers how to end its workers; the exit coordinator ends them before the store. */
export function setStorageThreadWorkerDisposer(dispose: () => void): void {
	disposeWorkers = dispose;
}

function spawnStorageWorker(): Worker {
	const hostEntry = workerHostEntry();
	return hostEntry
		? new Worker(hostEntry, { type: "module", argv: [SESSION_STORAGE_WORKER_ARG] })
		: new Worker(new URL("./storage-thread-entry.ts", import.meta.url).href, { type: "module" });
}

/** Main's side of the storage thread; see the module doc. */
export class StorageThreadHost {
	readonly #worker: Worker;
	readonly #death = new SharedArrayBuffer(4);
	#capabilities: StorageCapabilities | undefined;
	#main: RemoteSessionStorage | undefined;
	#orderly = false;
	#deadReason: string | undefined;
	#cancelExit: (() => void) | undefined;

	private constructor(worker: Worker) {
		this.#worker = worker;
	}

	/** Start the thread and open the store; resolves with the host once main's client is ready. */
	static async start(options: StorageThreadOpenOptions): Promise<StorageThreadHost> {
		const worker = spawnStorageWorker();
		const host = new StorageThreadHost(worker);
		const ready = Promise.withResolvers<StorageCapabilities>();
		worker.addEventListener("message", (event: MessageEvent) => {
			const data: unknown = event.data;
			if (isSubagentWorkerLog(data)) {
				receiveWorkerLog("storage", data);
				return;
			}
			if (typeof data !== "object" || data === null) return;
			const message = data as StorageThreadReady;
			if (message.type === "session-storage-ready") ready.resolve(message.capabilities);
			else if (message.type === "session-storage-failed") ready.reject(reviveThreadError(message.error));
		});
		worker.addEventListener("error", event => {
			const reason = `crashed: ${event.error instanceof Error ? event.error.message : event.message}`;
			ready.reject(new Error(`session storage thread ${reason}`));
			host.die(reason);
		});
		worker.addEventListener("close", event => {
			ready.reject(new Error(`session storage thread exited with code ${event.code} before its store opened`));
			if (!host.#orderly) host.die(`exited with code ${event.code}`);
		});
		const init: StorageThreadInit = { type: "session-storage-init", options, death: host.#death };
		worker.postMessage(init);
		let capabilities: StorageCapabilities;
		try {
			capabilities = await ready.promise;
		} catch (err) {
			host.#orderly = true;
			worker.terminate();
			throw err;
		}
		host.#capabilities = capabilities;
		const { ends } = host.clientEnds("main");
		host.#main = new RemoteSessionStorage(ends, capabilities, {
			onSyncFailure: error => host.die(error.message),
			// Main's client holds the loop open only while a call waits for its answer.
			unreferenced: true,
		});
		activeHost = host;
		// The thread does not hold the process open: a one-shot command prints its answer and exits, as it does with
		// the store on main. A call in flight is held by its own reply channel; the exit coordinator holds it again.
		if ("unref" in worker && typeof worker.unref === "function") worker.unref();
		host.#cancelExit = postmortem.register("session-storage-thread", () => host.shutdown(), {
			exitOnly: true,
			afterOthers: true,
			deadlineMs: STORAGE_EXIT_BOUND_MS + STORAGE_EXIT_REPORT_MS,
		});
		return host;
	}

	/** Main's client, its default store. */
	get main(): RemoteSessionStorage {
		if (!this.#main) throw new Error("session storage thread: not started");
		return this.#main;
	}

	/** The opened store's optional members and flags, which every client mirrors. */
	get capabilities(): StorageCapabilities {
		if (!this.#capabilities) throw new Error("session storage thread: not started");
		return this.#capabilities;
	}

	/** Why the thread is dead, or `undefined` while it lives. */
	get deadReason(): string | undefined {
		return this.#deadReason;
	}

	/** The storage thread's `Worker`, for the death watch's tests (they end it as a crash would). */
	get thread(): Worker {
		return this.#worker;
	}

	/**
	 * One more client's ends (a subagent worker's): the storage thread gets its own ends now, so frames the client sends
	 * before the thread reads them wait in the port. `transfer` lists the ports to transfer with the client's ends.
	 */
	clientEnds(client: string): { ends: StorageClientEnds; transfer: MessagePort[] } {
		const frames = new MessageChannel();
		const replies = new MessageChannel();
		const counter = new SharedArrayBuffer(4);
		const server: StorageServerEnds = {
			type: "session-storage-client",
			client,
			framePort: frames.port2,
			replyPort: replies.port2,
			counter,
		};
		this.#worker.postMessage(server, [frames.port2, replies.port2]);
		const ends: StorageClientEnds = {
			framePort: frames.port1,
			replyPort: replies.port1,
			counter,
			death: this.#death,
			client,
		};
		return { ends, transfer: [frames.port1, replies.port1] };
	}

	/** The client's thread ended: the storage thread closes its link and gives back what it took. */
	clientClosed(client: string): void {
		if (this.#deadReason !== undefined) return;
		const message: StorageClientClosed = { type: "session-storage-client-closed", client };
		this.#worker.postMessage(message);
	}

	/**
	 * The storage thread is dead: write the fatal record, set the death word, and end the process non-zero through
	 * postmortem. Idempotent; returns the error a failed sync call throws. It stops being the running host here, so the
	 * pool's own exit hook ends the subagent workers (the exit coordinator no longer can).
	 */
	die(reason: string): Error {
		const error = new SessionStorageThreadDeadError(reason);
		if (this.#deadReason !== undefined || this.#orderly) return error;
		this.#deadReason = reason;
		if (activeHost === this) activeHost = undefined;
		// The wake is the death word alone, outside every reply channel: each client's sync wait reads it on every slice
		// of its wait (`../thread/rpc`), so no client needs its reply counter bumped, nor main's loop to run.
		Atomics.store(new Int32Array(this.#death), 0, 1);
		logger.error("session.storage-thread.dead", { reason });
		process.stderr.write(`omp: fatal: ${error.message}\n`);
		this.#main?.close(`storage thread dead: ${reason}`);
		this.#worker.terminate();
		void postmortem.fatal(error);
		return error;
	}

	/** The exit coordinator; see the module doc. */
	async shutdown(): Promise<void> {
		this.#cancelExit?.();
		if (this.#deadReason !== undefined || this.#orderly) return;
		if ("ref" in this.#worker && typeof this.#worker.ref === "function") this.#worker.ref();
		try {
			disposeWorkers?.();
		} catch (err) {
			logger.warn("session storage thread: ending the subagent workers at exit failed", { err });
		}
		try {
			const { drained, released, spool, refused } = await this.main.drainAndRelease(STORAGE_EXIT_BOUND_MS);
			if (!drained)
				logger.warn("session storage thread: the store's queued writes did not drain at exit within the bound");
			if (!released)
				logger.warn("session storage thread: the store's release of held claims was not confirmed at exit");
			// The log is a file the person may never read: what the store refused at exit, and what an ended worker
			// made that the store does not hold, goes to standard error too, as the thread's death does.
			for (const { path, message } of refused) {
				logger.error("session storage thread: the store refused a session write at exit", { path, message });
				const where = path ?? "a session";
				process.stderr.write(`omp: the session store refused a write to ${where} at exit: ${message}\n`);
			}
			// Each ended worker's spooled entries: what its takeover wrote, and what the store still refused at exit.
			if (spool.held > 0 || spool.lost > 0 || spool.diverged > 0) {
				logger.error("session storage thread: entries of ended subagent workers were not written at exit", {
					spool,
				});
				const where = spool.heldPaths.length > 0 ? ` (${spool.heldPaths.join(", ")})` : "";
				process.stderr.write(
					`omp: the session store does not hold entries of ${spool.held + spool.lost + spool.diverged} ended subagent session(s)${where}\n`,
				);
			}
		} catch (err) {
			logger.warn("session storage thread: drain and release at exit failed", { err });
		}
		this.#orderly = true;
		if (activeHost === this) activeHost = undefined;
		this.#main?.close("exit");
		this.#worker.terminate();
	}
}

/** Start the storage thread for `options` and return main's client of it (see {@link StorageThreadHost}). */
export async function startSessionStorageThread(options: StorageThreadOpenOptions): Promise<RemoteSessionStorage> {
	const host = await StorageThreadHost.start(options);
	return host.main;
}
