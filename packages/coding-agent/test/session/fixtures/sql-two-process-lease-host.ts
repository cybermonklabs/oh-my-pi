/**
 * The host of a storage thread over `./sql-two-process-lease-entry.ts`, for the leased rows of
 * `../sql-two-process-witness.test.ts` (this process) and `./sql-two-process-peer.ts` (the peer). The handshake is
 * the one `./storage-thread-fault-host.ts` runs (the host's own, as `StorageThreadHost.start` runs it), over this
 * entry, plus {@link LeaseThread.stall}.
 */
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { StorageCapabilities, StorageClientEnds } from "@oh-my-pi/pi-coding-agent/session/storage-thread-protocol";
import type { StorageThreadFault } from "./storage-thread-fault-entry";
import type { FaultThread, StorageThreadState } from "./storage-thread-fault-host";

/** A stall of the thread's event loop that the row ends. */
export interface ThreadStall {
	/** End the stall; resolves with how long the thread stood still, once it runs again. */
	end(): Promise<number>;
}

export interface LeaseThread extends FaultThread {
	/**
	 * Block the thread's event loop until {@link ThreadStall.end} or `maxMs`; resolves once the thread blocks. Make
	 * no synchronous call of a client of this thread meanwhile: it waits for the thread.
	 */
	stall(maxMs: number): Promise<ThreadStall>;
}

/** Spawn the thread over `dsn` and open its store; resolves once the store is open. */
export async function startLeaseThread(dsn: string): Promise<LeaseThread> {
	const worker = new Worker(new URL("./sql-two-process-lease-entry.ts", import.meta.url).href, { type: "module" });
	const death = new SharedArrayBuffer(4);
	const ready = Promise.withResolvers<StorageCapabilities>();
	const drainHeld = Promise.withResolvers<void>();
	const writerFlushHeld = Promise.withResolvers<void>();
	const armed = new Map<StorageThreadFault, (() => void)[]>();
	const helds = new Map<string, PromiseWithResolvers<void>>();
	const heldLog: string[] = [];
	const heldSignal = (what: string): PromiseWithResolvers<void> => {
		let signal = helds.get(what);
		if (!signal) {
			signal = Promise.withResolvers<void>();
			helds.set(what, signal);
		}
		return signal;
	};
	let stalling: PromiseWithResolvers<void> | undefined;
	let stallEnded: PromiseWithResolvers<number> | undefined;
	const errors: string[] = [];
	const died = Promise.withResolvers<string>();
	// The `state` answers, in the order the row asked, as `./storage-thread-fault-host.ts` reads them.
	const states: ((state: StorageThreadState) => void)[] = [];
	worker.addEventListener("message", (event: MessageEvent) => {
		const data = event.data as {
			type?: string;
			capabilities?: StorageCapabilities;
			fault?: StorageThreadFault;
			what?: string;
			ms?: number;
		} | null;
		if (!data || typeof data !== "object") return;
		if (data.type === "session-storage-ready" && data.capabilities) ready.resolve(data.capabilities);
		else if (data.type === "test-storage-thread-drain-held") drainHeld.resolve();
		else if (data.type === "test-storage-thread-writer-flush-held") writerFlushHeld.resolve();
		else if (data.type === "test-storage-thread-held" && data.what) {
			heldLog.push(data.what);
			heldSignal(data.what).resolve();
		} else if (data.type === "test-storage-thread-fault-armed" && data.fault) armed.get(data.fault)?.shift()?.();
		else if (data.type === "test-two-process-stalling") stalling?.resolve();
		else if (data.type === "test-two-process-stall-ended") stallEnded?.resolve(data.ms ?? 0);
		else if (data.type === "test-storage-thread-state-answer") {
			const { heapSize, objectCount, objectTypeCounts, counts } = data as unknown as StorageThreadState;
			states.shift()?.({ heapSize, objectCount, objectTypeCounts, counts });
		}
	});
	worker.addEventListener("error", event => {
		const message = event.message || String(event.error);
		errors.push(message);
		died.resolve(message);
		ready.reject(new Error(`the lease storage thread died before its store opened: ${event.message}`));
	});
	worker.postMessage({
		type: "session-storage-init",
		options: {
			dsn,
			poolMax: 2,
			idleTimeoutSeconds: 20,
			createTable: true,
			openOnFirstUse: false,
			source: "OMP_SESSION_SQL_DSN_FILE",
			dsnFile: "the row's own database",
		},
		death,
	});
	let capabilities: StorageCapabilities;
	try {
		capabilities = await ready.promise;
	} catch (err) {
		worker.terminate();
		throw err;
	}
	const deathWord = new Int32Array(death);
	const clientEnds = (name: string): { ends: StorageClientEnds; transfer: MessagePort[] } => {
		const frames = new MessageChannel();
		const replies = new MessageChannel();
		const counter = new SharedArrayBuffer(4);
		worker.postMessage(
			{ type: "session-storage-client", client: name, framePort: frames.port2, replyPort: replies.port2, counter },
			[frames.port2, replies.port2],
		);
		return {
			ends: { framePort: frames.port1, replyPort: replies.port1, counter, death, client: name },
			transfer: [frames.port1, replies.port1],
		};
	};
	return {
		capabilities,
		errors,
		died: died.promise,
		drainHeld: drainHeld.promise,
		writerFlushHeld: writerFlushHeld.promise,
		held: (what: string) => heldSignal(what).promise,
		heldLog,
		clientEnds,
		clientClosed: (name: string) => worker.postMessage({ type: "session-storage-client-closed", client: name }),
		dead: () => Atomics.load(deathWord, 0) === 1,
		fault(fault: StorageThreadFault, match?: string): Promise<void> {
			const { promise, resolve } = Promise.withResolvers<void>();
			const waiters = armed.get(fault) ?? [];
			waiters.push(resolve);
			armed.set(fault, waiters);
			worker.postMessage({ type: "test-storage-thread-fault", fault, ...(match === undefined ? {} : { match }) });
			return promise;
		},
		state(): Promise<StorageThreadState> {
			const { promise, resolve } = Promise.withResolvers<StorageThreadState>();
			states.push(resolve);
			worker.postMessage({ type: "test-storage-thread-state" });
			return promise;
		},
		client(name: string): RemoteSessionStorage {
			const { ends } = clientEnds(name);
			return new RemoteSessionStorage(ends, capabilities, { spool: true, onSyncFailure: err => err });
		},
		async stall(maxMs: number): Promise<ThreadStall> {
			const word = new SharedArrayBuffer(4);
			stalling = Promise.withResolvers<void>();
			const ended = Promise.withResolvers<number>();
			stallEnded = ended;
			worker.postMessage({ type: "test-two-process-stall", word, maxMs });
			await stalling.promise;
			return {
				end(): Promise<number> {
					const view = new Int32Array(word);
					Atomics.store(view, 0, 1);
					Atomics.notify(view, 0);
					return ended.promise;
				},
			};
		},
		terminate: () => worker.terminate(),
	};
}
