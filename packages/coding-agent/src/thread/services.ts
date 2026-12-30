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
import type { SessionStorage } from "../session/session-storage";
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
	/**
	 * The store this worker opens its sessions on, as main reaches it: main's client of the session storage thread
	 * when the worker booted with a link to that thread (its default store is then a client of the same thread).
	 * Unset: the worker keeps its transcripts in its own file default.
	 */
	readonly transcriptStorage?: SessionStorage;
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
