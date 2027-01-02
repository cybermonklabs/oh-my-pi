/**
 * The host of a storage thread a row spawns itself, over `./storage-thread-fault-entry.ts`: the real thread entry
 * with one fault the row arms. `StorageThreadHost.start()` spawns the entry itself and has no seam for a fault, so a
 * row that needs one inside the thread is the host: the handshake below is the host's, in one row's worth of code,
 * and it serves a worker client (`clientEnds`, `clientClosed`) as a host does. Used by `../sql-storage-thread.test.ts`
 * and by `./storage-thread-rejection-process.ts`, which runs it outside the test runner; and, over
 * `./storage-thread-spy-entry.ts` instead, by `../storage-thread-members.test.ts`.
 */
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { StorageCapabilities, StorageClientEnds } from "@oh-my-pi/pi-coding-agent/session/storage-thread-protocol";
import type { StorageThreadFault } from "./storage-thread-fault-entry";
import type { StorageThreadSpyCommand } from "./storage-thread-spy-entry";

export interface FaultThread {
	/** The opened store's optional members and flags, as `StorageThreadHost.capabilities`. */
	readonly capabilities: StorageCapabilities;
	/** The worker's `error` events, which is how the host learns the thread died. */
	readonly errors: string[];
	/** Resolves with the first `error` event's message: the thread died. */
	readonly died: Promise<string>;
	/** Resolves when the drain `hold-drain` holds starts waiting. */
	readonly drainHeld: Promise<void>;
	/** Resolves when the writer flush `hold-writer-flush` holds starts waiting. */
	readonly writerFlushHeld: Promise<void>;
	/** Resolves when the step a fault holds says `what` (see the entry's module doc), also when it said so already. */
	held(what: string): Promise<void>;
	/** Every `what` a held step said, in the order the thread said them. */
	readonly heldLog: readonly string[];
	/** One more client's ends, as `StorageThreadHost.clientEnds`. */
	clientEnds(client: string): { ends: StorageClientEnds; transfer: MessagePort[] };
	/** The client's thread ended, as `StorageThreadHost.clientClosed`. */
	clientClosed(client: string): void;
	/** The death word the thread sets on its own fatal path, which every client's sync wait reads. */
	dead(): boolean;
	/**
	 * Arm `fault`, or give the spy entry a command; resolves once the thread has it in place. `match`, for the faults
	 * that take one (see the entry's module doc), is the end of the paths the fault acts on.
	 */
	fault(fault: StorageThreadFault | StorageThreadSpyCommand, match?: string): Promise<void>;
	/**
	 * The thread's heap after a full collection there (the entry's `state` command): `heapStats()` of `bun:jsc`, its
	 * `heapSize`, `objectCount` and `objectTypeCounts`, with the entry's own `counts` where it has them.
	 */
	state(): Promise<StorageThreadState>;
	/** A client driven from this thread, with a spool as a worker client's. */
	client(name: string): RemoteSessionStorage;
	terminate(): void;
}

/** What the entry's `state` command answers: the thread's heap after `Bun.gc(true)` there. */
export interface StorageThreadState {
	readonly heapSize: number;
	readonly objectCount: number;
	readonly objectTypeCounts: Readonly<Record<string, number>>;
	/** The entry's `storageThreadCounts()`, where the entry exports one (the records it keeps, by kind). */
	readonly counts?: Readonly<Record<string, unknown>>;
}

/** The thread's options a row may set, sent with the store's other options in `session-storage-init`. */
export interface FaultThreadOptions {
	/** The one deadline of a failed delete whose outcome stays unknown (`options.dropDeadlineMs`). */
	readonly dropDeadlineMs?: number;
	/** The thread's module: `./storage-thread-fault-entry.ts` when unset, or e.g. `./storage-thread-spy-entry.ts`. */
	readonly entry?: URL;
}

/** Spawn the thread over `dsn` and open its store; resolves once the store is open. */
export async function startFaultThread(dsn: string, threadOptions: FaultThreadOptions = {}): Promise<FaultThread> {
	const entry = threadOptions.entry ?? new URL("./storage-thread-fault-entry.ts", import.meta.url);
	const worker = new Worker(entry.href, { type: "module" });
	const death = new SharedArrayBuffer(4);
	const ready = Promise.withResolvers<StorageCapabilities>();
	const drainHeld = Promise.withResolvers<void>();
	const writerFlushHeld = Promise.withResolvers<void>();
	const armed = new Map<string, (() => void)[]>();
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
	const errors: string[] = [];
	const died = Promise.withResolvers<string>();
	// The `state` answers, in the order the row asked: the thread answers each command in turn.
	const states: ((state: StorageThreadState) => void)[] = [];
	worker.addEventListener("message", (event: MessageEvent) => {
		const data = event.data as {
			type?: string;
			capabilities?: StorageCapabilities;
			fault?: string;
			what?: string;
		} | null;
		if (!data || typeof data !== "object") return;
		if (data.type === "session-storage-ready" && data.capabilities) ready.resolve(data.capabilities);
		else if (data.type === "test-storage-thread-drain-held") drainHeld.resolve();
		else if (data.type === "test-storage-thread-writer-flush-held") writerFlushHeld.resolve();
		else if (data.type === "test-storage-thread-held" && data.what) {
			heldLog.push(data.what);
			heldSignal(data.what).resolve();
		} else if (data.type === "test-storage-thread-fault-armed" && data.fault) armed.get(data.fault)?.shift()?.();
		else if (data.type === "test-storage-thread-state-answer") {
			const { heapSize, objectCount, objectTypeCounts, counts } = data as unknown as StorageThreadState;
			states.shift()?.({ heapSize, objectCount, objectTypeCounts, counts });
		}
	});
	worker.addEventListener("error", event => {
		const message = event.message || String(event.error);
		errors.push(message);
		died.resolve(message);
		ready.reject(new Error(`the fixture storage thread died before its store opened: ${event.message}`));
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
			...(threadOptions.dropDeadlineMs === undefined ? {} : { dropDeadlineMs: threadOptions.dropDeadlineMs }),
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
		fault(fault: StorageThreadFault | StorageThreadSpyCommand, match?: string): Promise<void> {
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
		terminate: () => worker.terminate(),
	};
}
