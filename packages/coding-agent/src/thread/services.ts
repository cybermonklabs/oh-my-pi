/**
 * Contract for everything that crosses a main↔subagent-worker link.
 *
 * A {@link ThreadService} contributes both halves of one bridged concern
 * (agent registry, async jobs, auth, settings, …): on the main thread it adds
 * codecs/exported classes to each new worker link and hands the worker its
 * boot globals; on the worker it adds the matching imports and installs the
 * remote implementations as that thread's globals. The full list lives in
 * `./services/index.ts`; the pool and the worker entry install it in order.
 */
import type { ThreadId } from "./identity";
import type { MainThreadLink, WorkerThreadLink } from "./protocol";

/** Main-thread view of one worker, passed to service hooks. */
export interface WorkerPeer {
	readonly threadId: ThreadId;
	readonly link: MainThreadLink;
	/** Hold the worker alive (and its idle shutdown off) while main depends on it; returns an idempotent release. */
	retain?(): () => void;
	/**
	 * Settles once the worker's thread has stopped, after its exit hooks ran. A thread that is told
	 * to stop still runs until then, and the OS closes its descriptors only then: a lock or lease it
	 * took (a session's ownership lease) reads as held until this settles.
	 */
	readonly ended?: Promise<void>;
	/** Runs in flight plus resident holds ({@link retain}): 0 when the worker hosts nothing. */
	readonly load?: number;
	/** Runs of agent `agentId` in flight here, of those counted in {@link load}. */
	runsOf?(agentId: string): number;
	/** Stop the worker: its link closes and exit hooks run with `reason`. */
	terminate?(reason: string): void;
	/** Whether main stopped the worker ({@link terminate}), not the worker's own end; read by exit hooks. */
	readonly stopped?: boolean;
}

/** One bridged concern; every hook is optional. */
export interface ThreadService {
	/** Key of this service's entry in the boot globals. */
	readonly name: string;
	/** Main thread: register codecs, exported classes, and handlers on a new worker's link before it boots. */
	installMain?(peer: WorkerPeer): void;
	/** Main thread: value handed to the worker's {@link boot} (typically exported objects or snapshots). */
	globals?(peer: WorkerPeer): unknown;
	/** Main thread: the worker exited (crash or shutdown) and its link is closed. */
	onWorkerExit?(peer: WorkerPeer, reason: string): void;
	/** Worker thread: register codecs, imported classes, and handlers before boot. */
	installWorker?(link: WorkerThreadLink): void;
	/** Worker thread: consume this service's globals and install remote implementations. */
	boot?(globals: unknown, link: WorkerThreadLink): void | Promise<void>;
}
