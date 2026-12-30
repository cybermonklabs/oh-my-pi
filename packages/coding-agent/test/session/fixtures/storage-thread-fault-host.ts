/**
 * The host of a storage thread a row spawns itself, over `./storage-thread-fault-entry.ts`: the real thread entry
 * with one fault the row arms. `StorageThreadHost.start()` spawns the entry itself and has no seam for a fault, so a
 * row that needs one inside the thread is the host: the handshake below is the host's, in one row's worth of code,
 * and it serves a worker client (`clientEnds`, `clientClosed`) as a host does. Used by `../sql-storage-thread.test.ts`
 * and by `./storage-thread-rejection-process.ts`, which runs it outside the test runner.
 */
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { StorageCapabilities, StorageClientEnds } from "@oh-my-pi/pi-coding-agent/session/storage-thread-protocol";
import type { StorageThreadFault } from "./storage-thread-fault-entry";

export interface FaultThread {
	/** The opened store's optional members and flags, as `StorageThreadHost.capabilities`. */
	readonly capabilities: StorageCapabilities;
	/** The worker's `error` events, which is how the host learns the thread died. */
	readonly errors: string[];
	/** Resolves when the drain `hold-drain` holds starts waiting. */
	readonly drainHeld: Promise<void>;
	/** Resolves when the scan `hold-scan` holds starts waiting. */
	readonly scanHeld: Promise<void>;
	/** What each wait this thread timed said under the `say-drains` fault, oldest first. */
	readonly drainsSaid: Array<Record<string, unknown>>;
	/** Each line the thread logged about itself or a wait, under the `forward-lines` fault, oldest first. */
	readonly lines: Array<{ level: string; message: string; details?: Record<string, unknown> }>;
	/**
	 * Each write failure the exit said, under the `say-drains` fault, oldest first: one its drain took, and one a
	 * closed client's call took (`line` tells which).
	 */
	readonly exitSaid: Array<Record<string, unknown>>;
	/** One more client's ends, as `StorageThreadHost.clientEnds`. */
	clientEnds(client: string): { ends: StorageClientEnds; transfer: MessagePort[] };
	/** The client's thread ended, as `StorageThreadHost.clientClosed`. */
	clientClosed(client: string): void;
	/** The death word the thread sets on its own fatal path, which every client's sync wait reads. */
	dead(): boolean;
	/** Arm `fault`; resolves once the thread has it in place. */
	fault(fault: StorageThreadFault): Promise<void>;
	/** A client driven from this thread, with a spool as a worker client's. */
	client(name: string): RemoteSessionStorage;
	terminate(): void;
}

/** Spawn the thread over `dsn` and open its store; resolves once the store is open. */
export async function startFaultThread(dsn: string): Promise<FaultThread> {
	const worker = new Worker(new URL("./storage-thread-fault-entry.ts", import.meta.url).href, { type: "module" });
	const death = new SharedArrayBuffer(4);
	const ready = Promise.withResolvers<StorageCapabilities>();
	const drainHeld = Promise.withResolvers<void>();
	const scanHeld = Promise.withResolvers<void>();
	const armed = new Map<StorageThreadFault, (() => void)[]>();
	const errors: string[] = [];
	const drainsSaid: Array<Record<string, unknown>> = [];
	const exitSaid: Array<Record<string, unknown>> = [];
	const lines: Array<{ level: string; message: string; details?: Record<string, unknown> }> = [];
	worker.addEventListener("message", (event: MessageEvent) => {
		const data = event.data as {
			type?: string;
			capabilities?: StorageCapabilities;
			fault?: StorageThreadFault;
			details?: Record<string, unknown>;
			level?: string;
			message?: string;
		} | null;
		if (!data || typeof data !== "object") return;
		if (data.type === "session-storage-ready" && data.capabilities) ready.resolve(data.capabilities);
		else if (data.type === "test-storage-thread-drain-held") drainHeld.resolve();
		else if (data.type === "test-storage-thread-scan-held") scanHeld.resolve();
		else if (data.type === "test-storage-thread-drain-said" && data.details) drainsSaid.push(data.details);
		else if (data.type === "test-storage-thread-exit-said" && data.details) exitSaid.push(data.details);
		else if (data.type === "test-storage-thread-line" && data.level && data.message)
			lines.push({ level: data.level, message: data.message, details: data.details });
		else if (data.type === "test-storage-thread-fault-armed" && data.fault) armed.get(data.fault)?.shift()?.();
	});
	worker.addEventListener("error", event => {
		errors.push(event.message || String(event.error));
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
		drainHeld: drainHeld.promise,
		scanHeld: scanHeld.promise,
		drainsSaid,
		exitSaid,
		lines,
		clientEnds,
		clientClosed: (name: string) => worker.postMessage({ type: "session-storage-client-closed", client: name }),
		dead: () => Atomics.load(deathWord, 0) === 1,
		fault(fault: StorageThreadFault): Promise<void> {
			const { promise, resolve } = Promise.withResolvers<void>();
			const waiters = armed.get(fault) ?? [];
			waiters.push(resolve);
			armed.set(fault, waiters);
			worker.postMessage({ type: "test-storage-thread-fault", fault });
			return promise;
		},
		client(name: string): RemoteSessionStorage {
			const { ends } = clientEnds(name);
			return new RemoteSessionStorage(ends, capabilities, { spool: true, onSyncFailure: err => err });
		},
		terminate: () => worker.terminate(),
	};
}
