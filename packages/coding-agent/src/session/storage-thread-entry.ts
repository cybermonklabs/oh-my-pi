/**
 * The session storage thread (a Bun worker started by `./storage-thread-host`).
 *
 * It opens the process's one SQL session store exactly as main opened it before (same client options, claims on,
 * `createTable`, deferred open for `--no-session`) and serves one `RpcLink` per client: main's, and one per
 * subagent worker, each over a `MessageChannel` of its own (`./storage-thread-protocol`). The store's pool, claims,
 * lease heartbeat, index and per-path write order all live here, so a starved main thread or worker delays neither
 * the heartbeat nor another thread's writes.
 *
 * Per client it keeps the resources the client took (writers, claims, path holds, open iterators). When main says a
 * client is gone (its worker ended), the client's link is closed first, so nothing new is admitted, then its open
 * writers are closed (their accepted appends are in the store's queue already and land), its iterators are ended,
 * its holds dropped and its claims released.
 *
 * Its own fatal error path sets the shared death word and wakes every client's sync wait before the thread ends, so
 * a client blocked in a synchronous call stops at once; main then ends the process (R-death, see the host).
 */
import "../thread/worker-log-install";
import { sessionOpenFailure } from "./session-open-failure";
import { describeThreadError } from "./storage-thread-errors";
import { AsyncLocalStorage } from "node:async_hooks";
import { parentPort } from "node:worker_threads";
import { isEnoent, logger, postmortem, toError } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { SQL } from "bun";
import { type RpcFrame, RpcLink, rpcSync } from "../thread/rpc";
import type { SessionBlobTier } from "./blob-store";
import {
	SessionLeaseLostError,
	type SessionStorage,
	type SessionStorageWriter,
	SessionWriteConflictError,
	type TranscriptDirectorySnapshot,
} from "./session-storage";
import {
	annotateSessionStoreWaits,
	inSessionStorePhase,
	type SessionStoreWaitAnnotation,
	type SessionStoreWaitPending,
	type SessionStoreWaitStep,
	timeSessionStoreWait,
} from "./session-store-wait";
import { sessionScanFailures } from "./indexed-session-storage";
import {
	carryRefusalPath,
	carryScanReported,
	scanSkip,
	STORAGE_ASYNC_METHODS,
	STORAGE_BLOB_TIER_KIND,
	STORAGE_ITERATOR_KIND,
	STORAGE_SNAPSHOT_KIND,
	STORAGE_SPECIAL_METHODS,
	STORAGE_SYNC_METHODS,
	STORAGE_WRITER_KIND,
	type StorageBlobTierProtocol,
	type StorageCapabilities,
	type StorageClientApi,
	type StorageClientClosed,
	type StorageExitOutcome,
	type StorageGuardWord,
	type StorageIteratorProtocol,
	type StorageScanSkip,
	type StorageServerApi,
	type StorageServerEnds,
	type StorageSnapshotProtocol,
	type StorageThreadInit,
	type StorageThreadReady,
	type StorageWaitPhase,
	type StorageWriterProtocol,
} from "./storage-thread-protocol";
import { SqlSessionStorage } from "./sql-session-storage";
import { ClientSpool, type SpoolOutcome } from "./storage-thread-spool";

if (!parentPort) throw new Error("storage-thread-entry: missing parentPort");
const port = parentPort;

type ServerLink = RpcLink<StorageServerApi, StorageClientApi>;

/** One open chunked read a client iterates; ended on early return and when the client goes. */
class ExportedIterator {
	readonly #iterator: AsyncIterator<unknown>;
	readonly #peer: Peer;
	#done = false;

	constructor(iterable: AsyncIterable<unknown>, peer: Peer) {
		this.#iterator = iterable[Symbol.asyncIterator]();
		this.#peer = peer;
		peer.iterators.add(this);
	}

	async next(): Promise<{ done: boolean; value?: unknown }> {
		if (this.#done) return { done: true };
		const result = await this.#iterator.next();
		if (result.done) this.#finish();
		return result.done ? { done: true } : { done: false, value: result.value };
	}

	async end(): Promise<void> {
		if (this.#done) return;
		this.#finish();
		await this.#iterator.return?.();
	}

	#finish(): void {
		this.#done = true;
		this.#peer.iterators.delete(this);
	}
}

interface Peer {
	readonly client: string;
	readonly link: ServerLink;
	readonly counter: Int32Array;
	readonly writers: Set<SessionStorageWriter>;
	/** Each claim's idempotent release, until it ran. */
	readonly claims: Set<() => void>;
	readonly holds: Map<string, number>;
	readonly iterators: Set<ExportedIterator>;
	/** Entries this client's managers made and no read-back of this thread has shown yet (`./storage-thread-spool`). */
	readonly spool: ClientSpool;
	/** The path each of its writers appends to. */
	readonly writerPaths: WeakMap<SessionStorageWriter, string>;
	/** Set when this client's close began: what it takes after that is given back by its takeover. */
	closed: boolean;
	/** Its takeover, once the close began: it writes the spooled entries, then gives the claims and holds back. */
	takeover: Promise<void> | undefined;
	/** The calls it sent in a wait of its own that this thread still serves, by key ({@link ClientWait}). */
	readonly waits: Map<number, ClientWait>;
}

let death: Int32Array | undefined;
let store: SessionStorage | undefined;
const peers = new Map<string, Peer>();
/** Review fix 5: the managers' shared coordination, by `table\0key`: each value with the client that set it. */
const coordination = new Map<string, { value: unknown; client: string }>();
/** Waiters of `coordWhenClear`, by `table\0key`. */
const coordinationWaiters = new Map<string, Set<() => void>>();

/** Drop `slot` from the shared coordination and wake whoever waits for it to clear. */
function clearCoordination(slot: string): void {
	coordination.delete(slot);
	const waiters = coordinationWaiters.get(slot);
	coordinationWaiters.delete(slot);
	for (const wake of waiters ?? []) wake();
}
const pendingClients: StorageServerEnds[] = [];
const writers = new WeakSet<object>();
const snapshots = new WeakSet<object>();

/** Set the death word, which every client's sync wait reads on each slice of its wait; called on this thread's own fatal path. */
function declareDead(reason: unknown): void {
	if (death) Atomics.store(death, 0, 1);
	logger.error("Session storage thread failed", { err: reason });
}

globalThis.addEventListener("error", event => {
	declareDead(event instanceof ErrorEvent ? (event.error ?? event.message) : event);
});
// `process`'s event, not the global scope's `unhandledrejection`: Bun sends a worker's unhandled rejection to no
// `unhandledrejection` listener, only to `error` (which ends the thread), unless a `process` listener takes it.
process.on("unhandledRejection", reason => {
	// As main treats one (`postmortem`'s own handler): a rejection of a cleanup that was expected to lose its
	// race is a warning there, so it is one here too. No other rejection is treated differently: an unhandled
	// rejection here is a store fault, and the thread ends loudly (the `error` listener above sets the death word;
	// main then ends the process).
	if (postmortem.isExpectedCleanupError(reason)) {
		logger.warn("Session storage thread: ignoring an expected cleanup rejection", { err: reason });
		return;
	}
	throw reason;
});

/** A copy of `data`'s bytes alone: a view would clone its whole backing buffer across the port. */
const toBytes = (data: Uint8Array): Uint8Array => new Uint8Array(data);

/** What a drain waits for: one path's writes, the whole store's (`undefined`), or a session scan's sessions. */
type DrainTarget = string | undefined | { readonly sessions: readonly string[] };

/** How a wait line names `target`. */
function drainWait(target: DrainTarget): string {
	if (target === undefined) return "the drain of the whole store";
	if (typeof target === "string") return `the drain of ${target}`;
	return `the session scan of ${target.sessions.join(", ")}`;
}

/** Run `run` outside every wait: the context this module was loaded in, which holds none. */
const outsideWaits: <R>(run: () => R) => R = AsyncLocalStorage.snapshot();

/** What `step` reads pending now; `undefined` when it cannot say (never 0 for unknown). */
function readPending(step: SessionStoreWaitStep): SessionStoreWaitPending | undefined {
	try {
		const pending = step.pending?.();
		return pending && { count: pending.count, sample: [...pending.sample] };
	} catch {
		return undefined;
	}
}

/** A phase as it crosses to the client ({@link StorageWaitPhase}). */
function crossing(step: SessionStoreWaitStep): StorageWaitPhase {
	const reads = step.pending !== undefined;
	return {
		wait: step.wait,
		session: step.session,
		path: step.path,
		reads,
		pending: reads ? readPending(step) : undefined,
	};
}

/** One open phase of a {@link ClientWait}; `here` ends it on this thread's own wait, once it moved there. */
interface ClientPhase {
	readonly step: SessionStoreWaitStep;
	here?: () => void;
}

/**
 * A wait of a client, which the client times from before it sent the call this thread serves in it (the `wait` of
 * `op`, of a writer's `flush`, of `drainAndRelease`). Each phase this thread runs for the call goes to the client by
 * the call's key (`waitPhase`, `waitPhaseEnd`), with what it reads pending, and none starts a timer here: one line
 * per interval, the client's. The client's wait ends when the call settles, and it waits for nothing after that.
 * So the work of the call that no client wait covers is this thread's alone, and gets a wait of this thread's own,
 * with a timer ({@link #takeOver}), that the phases still open move to:
 * - when the client goes before the call settled ({@link adopt});
 * - when the call settles while phases it started still run ({@link settle}): a store wait the call began that
 *   outlives it, such as a store-timed drain past the bound of main's exit.
 * That wait ends once the call settled and its last phase ended. So no wait is left without a timer, and no timer
 * outlives the work it says.
 */
class ClientWait implements SessionStoreWaitAnnotation {
	readonly #peer: Peer;
	readonly #key: number;
	readonly #what: SessionStoreWaitStep;
	readonly #phases = new Map<number, ClientPhase>();
	/** Resolved once the call settled and no phase is open: this thread's own wait of the call, if any, ends then. */
	readonly #done = Promise.withResolvers<void>();
	#next = 1;
	#settled = false;
	/** Set once this thread owns the rest of the call: phases go to this thread's own wait of it. */
	#own: (<R>(run: () => R) => R) | undefined;

	constructor(peer: Peer, key: number, what: SessionStoreWaitStep) {
		this.#peer = peer;
		this.#key = key;
		this.#what = what;
	}

	enter(step: SessionStoreWaitStep): () => void {
		const phase = this.#next++;
		const record: ClientPhase = { step };
		this.#phases.set(phase, record);
		if (this.#own) record.here = this.#phaseHere(step);
		else this.#send(() => this.#peer.link.notify("waitPhase", this.#key, phase, crossing(step)));
		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			this.#phases.delete(phase);
			if (record.here) record.here();
			else this.#send(() => this.#peer.link.notify("waitPhaseEnd", this.#key, phase));
			this.#endIfDone();
		};
	}

	/** The client said a line: send what each open phase reads pending now, for its next one. */
	refresh(): void {
		if (this.#own) return;
		for (const [phase, { step }] of this.#phases) {
			if (!step.pending) continue;
			this.#send(() => this.#peer.link.notify("waitPhasePending", this.#key, phase, readPending(step)));
		}
	}

	/**
	 * The call settled, and the client's wait of it ended with it. A phase still open is work the call started that
	 * runs on: this thread owns it, and times it until the last such phase ends.
	 */
	settle(): void {
		this.#settled = true;
		if (this.#phases.size > 0) this.#takeOver(`${this.#what.wait}: work still running after its call settled`);
		this.#endIfDone();
	}

	/** The client went before the call settled: this thread owns the rest of the call, and times it. */
	adopt(): void {
		this.#takeOver(`${this.#what.wait}, for client ${this.#peer.client}, which closed`);
	}

	/** Start this thread's own wait of the call, as `wait`, and move the open phases to it; once only. */
	#takeOver(wait: string): void {
		if (this.#own) return;
		const what = { ...this.#what, wait };
		outsideWaits(() => {
			void timeSessionStoreWait(what, () => {
				// The wait's own context: a phase entered in it later is a phase of this wait.
				this.#own = AsyncLocalStorage.snapshot();
				for (const record of this.#phases.values()) record.here ??= this.#phaseHere(record.step);
				return this.#done.promise;
			});
		});
	}

	/** This thread's own wait of the call, if it has one, ends once the call settled and its last phase ended. */
	#endIfDone(): void {
		if (this.#settled && this.#phases.size === 0) this.#done.resolve();
	}

	/** `step` as a phase of this thread's own wait of the call; the returned function ends it. */
	#phaseHere(step: SessionStoreWaitStep): () => void {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#own?.(() => void timeSessionStoreWait(step, () => promise));
		return resolve;
	}

	/** A phase that cannot reach the client costs its line there, and is said here; never the call. */
	#send(note: () => void): void {
		try {
			note();
		} catch (err) {
			logger.warn("Session storage thread: a wait's phase did not reach its client", {
				client: this.#peer.client,
				err,
			});
		}
	}
}

/**
 * Serve `serve` for `peer`. A call the client sent in a wait of its own (`key`) is served for that wait: each wait
 * inside it is a phase of the client's ({@link ClientWait}), and no timer starts here, since the client's runs from
 * before it sent the call. A call sent in no wait is served as it is: its caller waits for nothing it timed, and a
 * timer here would say a wait no caller is in.
 */
function servedInWait<T>(
	peer: Peer,
	key: number | undefined,
	what: SessionStoreWaitStep,
	serve: () => Promise<T> | T,
): Promise<T> | T {
	if (key === undefined) return serve();
	const wait = new ClientWait(peer, key, what);
	peer.waits.set(key, wait);
	return annotateSessionStoreWaits(wait, serve).finally(() => {
		wait.settle();
		if (peer.waits.get(key) === wait) peer.waits.delete(key);
	});
}

/** Run `method` of the store for `peer` with `args`, adapting the members whose values cannot cross as they are. */
function dispatch(peer: Peer, method: string, args: unknown[]): unknown {
	const s = store;
	if (!s) throw new Error("session storage thread: the store is not open");
	const fn = Reflect.get(s, method);
	if (typeof fn !== "function") throw new Error(`session storage thread: the store has no ${method}`);
	switch (method) {
		case "holdPath": {
			const [path] = args as [string];
			fn.call(s, path);
			peer.holds.set(path, (peer.holds.get(path) ?? 0) + 1);
			return undefined;
		}
		case "releasePath": {
			const [path] = args as [string];
			const held = peer.holds.get(path) ?? 0;
			// A release this client never took belongs to no hold of its own: forwarding it would drop another
			// client's hold of the same path.
			if (held === 0) return undefined;
			const released = fn.call(s, path);
			// Counted once the store has taken the release, so a throw leaves the hold this peer still owns.
			if (held <= 1) peer.holds.delete(path);
			else peer.holds.set(path, held - 1);
			return released;
		}
		case "writeTextAtomic":
		case "writeLinesAtomic": {
			const [path, body, options] = args as [
				string,
				unknown,
				(Record<string, unknown> & { guard?: StorageGuardWord }) | undefined,
			];
			// A whole body for a spooled path is the manager's intended content: spooled until a read-back shows it.
			const spooled = peer.spool.has(path);
			const text = spooled ? bodyText(body) : "";
			if (spooled) peer.spool.acceptBody(path, text);
			const { guard, ...rest } = options ?? {};
			const written = (
				guard
					? fn.call(s, path, body, { ...rest, commitGuard: () => Atomics.load(guard.word, 0) === 1 })
					: fn.call(s, path, body, options)
			) as Promise<void>;
			if (spooled) {
				void written
					.then(
						() => peer.spool.prune(s, path, 0),
						(err: unknown) => {
							// Fix 2: the store refused this body because the content it stated is not the stored
							// one. The refusal is its writer's answer; no takeover may write it over the session
							// the store holds.
							if (err instanceof SessionWriteConflictError) peer.spool.refuseBody(path, text);
						},
					)
					.catch(() => {});
			}
			return written;
		}
		case "writeTextSync":
		case "writeLinesSync": {
			const [path, body] = args as [string, unknown];
			if (!peer.spool.has(path)) return fn.apply(s, args);
			const text = bodyText(body);
			peer.spool.acceptBody(path, text);
			let result: unknown;
			try {
				result = fn.apply(s, args);
			} catch (err) {
				// Fix 2: as above, a refused body is never replayed by a takeover.
				if (err instanceof SessionWriteConflictError) peer.spool.refuseBody(path, text);
				throw err;
			}
			void peer.spool.prune(s, path, 0);
			return result;
		}
		case "deleteSessionWithArtifacts":
		case "unlink": {
			// Fix 5: the drop wins over every write of this path a client still has spooled: an adoption that
			// wrote them after the drop would bring the session back. So an adoption of the path waits for the
			// store's answer, and only a drop that leaves no session there forgets them (the store dropped it, or
			// held none: ENOENT). One it refused leaves the session there, and its spooled entries, and the entries
			// made on it later, as they were.
			const answered = beginPathDrop(String(args[0]));
			let result: unknown;
			try {
				result = fn.apply(s, args);
			} catch (error) {
				answered(isEnoent(error));
				throw error;
			}
			if (!(result instanceof Promise)) {
				answered(true);
				return result;
			}
			return result.then(
				value => {
					answered(true);
					return value;
				},
				(error: unknown) => {
					answered(isEnoent(error));
					throw error;
				},
			);
		}
		case "openWriter": {
			const writer = fn.apply(s, args) as SessionStorageWriter;
			writers.add(writer);
			peer.writers.add(writer);
			peer.writerPaths.set(writer, String(args[0]));
			return writer;
		}
		case "claimSession": {
			const release = fn.apply(s, args) as (() => void) | null;
			return release === null ? null : trackClaim(peer, release);
		}
		case "acquireSessionClaim":
			return (fn.apply(s, args) as Promise<(() => void) | null>).then(release =>
				release === null ? null : trackClaim(peer, release),
			);
		case "trackTranscriptDirectories": {
			const snapshot = fn.call(s) as TranscriptDirectorySnapshot | undefined;
			if (snapshot) snapshots.add(snapshot);
			return snapshot;
		}
		case "trackTranscriptIndex": {
			const predicate = fn.apply(s, args) as ((paths: ReadonlySet<string>) => boolean) | undefined;
			return predicate ? rpcSync((paths: ReadonlySet<string>) => predicate(paths)) : undefined;
		}
		case "readChunks":
		case "readChunksRefreshing":
			return new ExportedIterator(fn.apply(s, args) as AsyncIterable<unknown>, peer);
		case "waitForAppendAdmission":
			return (fn.apply(s, args) as Promise<void> | undefined) ?? undefined;
		case "drainSessions": {
			// `files`, `giveUp` and `skip` are callbacks of the caller, which no port carries: the client sends the
			// files its `files` returned, a word it sets when its `giveUp` turns true (as an atomic write's guard
			// crosses), and `skip`'s answers (`StorageScanSkip`). So this scan reads one list, while a scan on the
			// store's own thread re-reads it at each look; a close, its one caller, names the session it closes and
			// the ones it left, which do not change while it runs.
			const [files, options] = args as [
				string[],
				{ boundMs?: number; giveUp?: StorageGuardWord; skip?: StorageScanSkip } | undefined,
			];
			const word = options?.giveUp;
			// A phase of the wait the client timed this scan in, from before it sent it; this thread times nothing.
			return inSessionStorePhase({ wait: drainWait({ sessions: files }) }, () =>
				(
					fn.call(s, () => files, {
						boundMs: options?.boundMs,
						giveUp: word ? () => Atomics.load(word.word, 0) === 1 : undefined,
						skip: options?.skip ? scanSkip(options.skip) : undefined,
					}) as Promise<readonly string[]>
				).catch((error: unknown) => {
					// The mark of a scan that finished is a symbol, which no copy of an error carries: it crosses
					// as a field.
					throw carryScanReported(error);
				}),
			);
		}
		default:
			if (STORAGE_SYNC_METHODS.has(method) || STORAGE_ASYNC_METHODS.has(method)) return fn.apply(s, args);
			throw new Error(`session storage thread: ${method} is not served`);
	}
}

/** How many dropped paths the thread remembers (a long run drops many; only a pending write of one can bring it back). */
const DROPPED_PATHS_KEPT = 256;
/** Fix 5: paths a session was dropped from: every spooled write of one is forgotten, and a later one is refused. */
const droppedPaths = new Set<string>();

/**
 * Record that `path`'s session was dropped, and forget what every client spooled for it. Each entry a client had
 * spooled there gets its outcome said, by id: no write of it will follow.
 */
function notePathDropped(path: string): void {
	droppedPaths.delete(path);
	droppedPaths.add(path);
	for (const oldest of droppedPaths) {
		if (droppedPaths.size <= DROPPED_PATHS_KEPT) break;
		droppedPaths.delete(oldest);
	}
	for (const peer of peers.values()) {
		if (!peer.spool.has(path)) continue;
		const entries = peer.spool.pendingIds(path);
		peer.spool.forget(path);
		if (entries.length === 0) continue;
		logger.info(
			"Session storage thread: a session was dropped; the entries its client spooled there are not written",
			{ client: peer.client, path, entries, outcome: "dropped" },
		);
	}
}

/** Drops of a path the store has not answered yet, with how many: an adoption of the path waits for the answers. */
const pathDrops = new Map<string, { pending: number; answered: PromiseWithResolvers<void> }>();

/**
 * A drop of `path` was sent to the store. The result takes the store's answer, once: `true` when no session is left
 * there (then {@link notePathDropped}), `false` when the store refused (the session is still there: nothing changes).
 */
function beginPathDrop(path: string): (made: boolean) => void {
	let drop = pathDrops.get(path);
	if (!drop) {
		drop = { pending: 0, answered: Promise.withResolvers<void>() };
		pathDrops.set(path, drop);
	}
	drop.pending++;
	const current = drop;
	let answered = false;
	return made => {
		if (answered) return;
		answered = true;
		if (made) notePathDropped(path);
		if (--current.pending > 0) return;
		if (pathDrops.get(path) === current) pathDrops.delete(path);
		current.answered.resolve();
	};
}

/** A claim's release as the client receives it: synchronous for the client, idempotent, dropped from the peer's table. */
function trackClaim(peer: Peer, release: () => void): () => void {
	let released = false;
	const once = rpcSync((): void => {
		if (released) return;
		released = true;
		peer.claims.delete(once);
		release();
	});
	peer.claims.add(once);
	// Fix 1: an acquisition that finished after its client's close took a lease row and this store's writer slot,
	// and no one is left to give them back: release it as the close released the claims it found, after the
	// takeover (which writes under them) has ended.
	if (peer.closed) void (peer.takeover ?? Promise.resolve()).then(() => releaseLateClaim(peer.client, once));
	return once;
}

/** Give back a claim whose acquisition finished after its client closed; the release is idempotent. */
function releaseLateClaim(client: string, release: () => void): void {
	try {
		release();
	} catch (err) {
		logger.warn("Session storage thread: a closed client's late claim failed to release", { client, err });
	}
}

/** Bounded wait: `true` when `work` settled first and resolved, `false` on rejection or at the bound. */
async function within(work: Promise<unknown>, boundMs: number): Promise<boolean> {
	const { promise: bound, resolve } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolve(false), boundMs);
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => false,
			),
			bound,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Say each write failure the exit coordinator's drain of the whole store took, with the path it was refused on: the
 * drain takes every failure out of the store's record, and a failure not said here is said nowhere, since the
 * exit's outcome holds only whether the drain ended. A failure whose path the store cannot name says so (`path`
 * undefined).
 */
function sayExitDrainFailures(s: SessionStorage, error: unknown): void {
	const failures = sessionScanFailures(error) ?? [{ path: s.refusalPath?.(error), error }];
	for (const failure of failures) {
		logger.warn("Session storage thread: the exit drain took a write failure", {
			path: failure.path,
			error: toError(failure.error).message,
			failures: failures.length,
		});
	}
}

/** A write failure that a closed client's call took and that no answer carried to it ({@link noteUnreceivedFailure}). */
interface UnreceivedFailure {
	client: string;
	method: string;
	path: string | undefined;
	error: string;
}

/** The write failures closed clients' calls took, which the exit says ({@link sayUnreceivedFailures}). */
const unreceivedFailures: UnreceivedFailure[] = [];

/**
 * A call of `client`, which closed while the call ran, failed: its link is closed, so no answer carries the failure.
 * Say it now. A write failure (any failure of a drain, or one the store names the refused path of) is one the store
 * gave up its own record of when the call took it, so it is kept too, and the exit says it again and does not
 * report the store drained.
 */
function noteUnreceivedFailure(
	s: SessionStorage | undefined,
	client: string,
	method: string,
	named: string | undefined,
	error: unknown,
): void {
	const drained = method === "drain" ? named : undefined;
	const failures = sessionScanFailures(error) ?? [{ path: s?.refusalPath?.(error, drained), error }];
	for (const failure of failures) {
		const write = method === "drain" || failure.path !== undefined;
		const said: UnreceivedFailure = {
			client,
			method,
			path: failure.path ?? named,
			error: toError(failure.error).message,
		};
		if (write) unreceivedFailures.push(said);
		logger.error("Session storage thread: a closed client's call failed, and no answer reached it", {
			...said,
			write,
		});
	}
}

/** At exit: say each write failure a closed client's call took ({@link noteUnreceivedFailure}); how many there were. */
function sayUnreceivedFailures(): number {
	for (const failure of unreceivedFailures) {
		logger.warn("Session storage thread: the exit found a write failure a closed client's call took", {
			...failure,
			failures: unreceivedFailures.length,
		});
	}
	return unreceivedFailures.length;
}

function addPeer(ends: StorageServerEnds): void {
	let frames: ((frame: RpcFrame) => void) | undefined;
	ends.framePort.on("message", (data: unknown) => frames?.(data as RpcFrame));
	const link: ServerLink = new RpcLink(
		{
			send: frame => ends.framePort.postMessage(frame),
			listen: handler => {
				frames = handler;
				return () => {
					if (frames === handler) frames = undefined;
				};
			},
		},
		{
			name: `storage↔${ends.client}`,
			syncReplies: { port: ends.replyPort, counter: new Int32Array(ends.counter) },
		},
	);
	const peer: Peer = {
		client: ends.client,
		link,
		counter: new Int32Array(ends.counter),
		writers: new Set(),
		claims: new Set(),
		holds: new Map(),
		iterators: new Set(),
		spool: new ClientSpool(),
		writerPaths: new WeakMap(),
		closed: false,
		takeover: undefined,
		waits: new Map(),
	};
	link.exportClass<SessionStorageWriter, StorageWriterProtocol>(
		STORAGE_WRITER_KIND,
		(v): v is SessionStorageWriter => typeof v === "object" && v !== null && writers.has(v),
		{
			appendSync: (w, line, spend) => w.appendSync?.(line, spend as never),
			append: (w, line, spend) => w.append(line, spend as never),
			flush: (w, wait) => {
				const path = peer.writerPaths.get(w);
				const what = { wait: `the writer flush of ${path ?? "a session"}`, path };
				// Served for the wait the client timed this flush in, if any: a phase of it, with no timer here.
				const flushed = Promise.resolve(
					servedInWait(peer, wait, what, () => inSessionStorePhase(what, () => w.flush())),
				);
				// A confirmed flush past the spool's size bound reads the path back and drops what it shows.
				const s = store;
				if (path !== undefined && s && peer.spool.has(path)) {
					void flushed.then(() => peer.spool.prune(s, path)).catch(() => {});
				}
				return flushed;
			},
			flushSync: w => w.flushSync?.(),
			isOpen: w => w.isOpen(),
			close: async w => {
				try {
					await w.close();
				} finally {
					peer.writers.delete(w);
					// The manager closed the writer: read the path back, and drop what the store shows.
					const path = peer.writerPaths.get(w);
					const s = store;
					if (path !== undefined && s && peer.spool.has(path)) void peer.spool.prune(s, path, 0);
				}
			},
			getError: w => w.getError(),
		},
	);
	link.exportClass<TranscriptDirectorySnapshot, StorageSnapshotProtocol>(
		STORAGE_SNAPSHOT_KIND,
		(v): v is TranscriptDirectorySnapshot => typeof v === "object" && v !== null && snapshots.has(v),
		{
			observe: (snap, dir) => snap.observe(dir),
			invalidate: snap => snap.invalidate(),
			isCurrent: snap => snap.isCurrent(),
		},
	);
	link.exportClass<ExportedIterator, StorageIteratorProtocol>(
		STORAGE_ITERATOR_KIND,
		(v): v is ExportedIterator => v instanceof ExportedIterator,
		{
			next: it => it.next(),
			return: it => it.end(),
		},
	);
	link.exportClass<SessionBlobTier, StorageBlobTierProtocol>(
		STORAGE_BLOB_TIER_KIND,
		(v): v is SessionBlobTier => v !== undefined && v === store?.blobTier,
		{
			store: (tier, hash, data, mimeType) => tier.store(hash, Buffer.from(toBytes(data)), mimeType),
			call: (tier, method, args) => {
				switch (method) {
					case "read": {
						const [hashes, visit] = args as [string[], (hash: string, data: Uint8Array) => Promise<void>];
						return tier.read(hashes, (hash, data) => visit(hash, toBytes(data)));
					}
					case "repair": {
						const [hashes, local] = args as [string[], (hash: string) => Promise<Uint8Array | null>];
						return tier.repair(hashes, async hash => {
							const bytes = await local(hash);
							return bytes ? Buffer.from(toBytes(bytes)) : null;
						});
					}
					default: {
						const fn = Reflect.get(tier, method);
						if (typeof fn !== "function")
							throw new Error(`session storage thread: the blob tier has no ${method}`);
						return fn.apply(tier, args);
					}
				}
			},
		},
	);
	link.handle("op", (method, args, wait) => {
		const serve = (): unknown => {
			// A same-path call (a revive of the session) waits for the adoption of a dead client's spooled entries there.
			if (adoptions.size > 0 && STORAGE_ASYNC_METHODS.has(method)) {
				for (const arg of args) {
					if (typeof arg !== "string") continue;
					const adoption = adoptions.get(arg);
					if (!adoption) continue;
					const what = { wait: `the adoption of a closed client's spooled entries on ${arg}`, path: arg };
					return inSessionStorePhase(what, () => adoption).then(() => dispatch(peer, method, args));
				}
			}
			return dispatch(peer, method, args);
		};
		const drained = method === "drain" && typeof args[0] === "string" ? args[0] : undefined;
		const path = args.find((arg): arg is string => typeof arg === "string");
		// A drain is a phase of the wait the client timed it in, from before it sent it; this thread times nothing.
		const what =
			method === "drain"
				? { wait: drainWait(drained), path }
				: { wait: `the ${method}${path === undefined ? "" : ` of ${path}`}`, path };
		const run = (): unknown =>
			servedInWait(peer, wait, what, method === "drain" ? () => inSessionStorePhase(what, serve) : serve);
		// The store keys its `refusalPath` answer by the error object, which never reaches the client: the answer
		// goes with the error ({@link carryRefusalPath}), asked for the path of a drain call.
		const s = store;
		const answer = (error: unknown): unknown => (s?.refusalPath ? carryRefusalPath(s, error, drained) : error);
		let result: unknown;
		try {
			result = run();
		} catch (error) {
			throw answer(error);
		}
		if (!(result instanceof Promise)) return result;
		return result.catch((error: unknown) => {
			// The client closed while this ran: its link is closed, so no answer carries this failure to it.
			if (peer.closed) noteUnreceivedFailure(s, peer.client, method, drained ?? path, error);
			throw answer(error);
		});
	});
	link.onNotify("waitRefresh", key => peer.waits.get(key)?.refresh());
	link.handle("spoolAccept", (path, entries, prefix, materialize) => {
		const ids = entries.map(entry => entry.id);
		// Fix 5: an entry a manager made on a session the store dropped belongs to no stored session: it is not
		// spooled, so no takeover writes it. Each such entry is said by id, in this line and in the receipt. The
		// manager does not read the receipt (`SessionManager.#spoolEntry`): this line is where the refusal is said.
		// Only a drop the store made counts (`beginPathDrop`), and only the last DROPPED_PATHS_KEPT paths: an entry
		// made while a drop is still in flight is spooled, and said by id if the store then drops the session.
		if (droppedPaths.has(path)) {
			logger.info("Session storage thread: entries made on a dropped session were not spooled", {
				client: peer.client,
				path,
				entries: ids,
			});
			return { path, accepted: [], canceled: ids, reason: "dropped" as const };
		}
		peer.spool.accept(path, entries, prefix, materialize);
		return { path, accepted: ids, canceled: [] };
	});
	link.handle("admissionPending", () => {
		const pending = store?.waitForAppendAdmission?.();
		pending?.catch(() => {});
		return pending !== undefined;
	});
	link.handle("drainAndRelease", (boundMs, wait) => {
		const s = store;
		if (!s) return { drained: true, released: true, spool: { ...adoptionOutcomes, heldPaths: [] } };
		// Each step is a phase of the wait main timed this call in, from before it sent it, and each ends at its bound.
		const exit = async (): Promise<StorageExitOutcome> => {
			// R-exit: every other client is gone or going (the pool ended its workers): close each here, in this
			// order, so its spooled entries are adopted before the drain, whatever order main's messages arrive in.
			for (const other of [...peers.keys()]) if (other !== peer.client) void closePeer(other);
			adoptionDeadline = performance.now() + boundMs;
			const wake = setTimeout(() => wakeAdoptions.resolve(), boundMs);
			const adopted = await inSessionStorePhase({ wait: "the adoption of closed clients' spooled entries" }, () =>
				within(Promise.all(takeovers), boundMs),
			);
			clearTimeout(wake);
			wakeAdoptions.resolve();
			const drained = await inSessionStorePhase({ wait: "the drain of the whole store at exit" }, () =>
				within(
					s.drain().catch((error: unknown) => {
						sayExitDrainFailures(s, error);
						throw error;
					}),
					boundMs,
				),
			);
			// A write failure a closed client's call took reached nobody but this thread's log: the exit says each
			// again, and the store is not reported drained while one stands.
			const unreceived = sayUnreceivedFailures();
			const releaseHeld = s.releaseHeldClaims?.bind(s);
			const released = releaseHeld
				? await inSessionStorePhase({ wait: "the release of the store's held claims at exit" }, () =>
						within(releaseHeld(), boundMs),
					)
				: true;
			// Read now, with the outcomes: a path still adopting when the takeovers were waited for may have been
			// written during the drain, and counting the snapshot before it would report it both held and confirmed.
			const heldPaths = [...adoptions.keys()];
			const spool = { ...adoptionOutcomes, held: adoptionOutcomes.held + heldPaths.length, heldPaths };
			return { drained: drained && adopted && unreceived === 0, released, spool };
		};
		return servedInWait(peer, wait, { wait: "the exit's adoption, drain and claim release" }, exit);
	});
	link.handle("blobTier", () => store?.blobTier);
	link.onNotify("coordPut", (table, key, value) => {
		const slot = `${table}\0${key}`;
		if (value === undefined) clearCoordination(slot);
		else coordination.set(slot, { value, client: peer.client });
	});
	link.handle("coordGet", (table, key) => coordination.get(`${table}\0${key}`)?.value);
	link.handle("coordWhenClear", (table, key) => {
		const slot = `${table}\0${key}`;
		if (!coordination.has(slot)) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		let waiters = coordinationWaiters.get(slot);
		if (!waiters) {
			waiters = new Set();
			coordinationWaiters.set(slot, waiters);
		}
		waiters.add(resolve);
		return promise;
	});
	link.onNotify("coordPublish", (topic, payload) => {
		for (const other of peers.values()) if (other !== peer) other.link.notify("coordEvent", topic, payload);
	});
	link.handle("ping", nonce => nonce);
	peers.set(ends.client, peer);
}

/** Paths whose spooled entries a takeover is writing, each with its outcome; a same-path call waits for it. */
const adoptions = new Map<string, Promise<SpoolOutcome>>();
/** Takeovers still running (each ends when its paths settled and it gave back the claims and holds it took). */
const takeovers = new Set<Promise<void>>();
/** Set by the exit coordinator: an adoption the store still refuses at this time stops and reports `held`. */
let adoptionDeadline: number | undefined;
/** Resolved at the exit bound: a retry timer waiting then fires at once. */
const wakeAdoptions = Promise.withResolvers<void>();
const adoptionOutcomes: Record<SpoolOutcome, number> = {
	confirmed: 0,
	unmaterialized: 0,
	diverged: 0,
	held: 0,
	lost: 0,
	dropped: 0,
};
const ADOPT_RETRY_FIRST_MS = 250;
const ADOPT_RETRY_MAX_MS = 5_000;

/** A body as one string (a lines iterable arrives as an array). */
function bodyText(body: unknown): string {
	if (typeof body === "string") return body;
	return Array.from(body as Iterable<string>).join("");
}

/**
 * Write a dead client's spooled entries on `path` (see `ClientSpool.settle`); while the store refuses, try again on a
 * timer with backoff, until it accepts or the exit coordinator's bound passes.
 */
async function adopt(client: string, spool: ClientSpool, path: string): Promise<SpoolOutcome> {
	let delayMs = ADOPT_RETRY_FIRST_MS;
	for (let attempt = 1; ; attempt++) {
		// A drop of the path the store has not answered yet decides whether these entries are written.
		await pathDrops.get(path)?.answered.promise;
		const entries = spool.pendingCount(path);
		// Fix 5: the session was dropped; writing these entries would make the store hold it again.
		if (droppedPaths.has(path)) {
			logger.info(
				"Session storage thread: a dead client's session was dropped; its spooled entries were not written",
				{ client, path, entries },
			);
			return "dropped";
		}
		try {
			const s = store;
			if (!s) throw new Error("session storage thread: the store is not open");
			const outcome = await spool.settle(s, path);
			if (outcome === "diverged") {
				logger.error(
					"Session storage thread: a dead client's spooled entries do not follow the stored session; nothing was written",
					{ client, path, entries },
				);
			} else {
				logger.info("Session storage thread: adopted a dead client's spooled entries", {
					client,
					path,
					entries,
					outcome,
					attempt,
				});
			}
			return outcome;
		} catch (err) {
			// Fix 3: another holder took the session's lease over, so this store will never write these entries:
			// a retry here would hold the path's adoption open, and with it every call of main that names it.
			if (err instanceof SessionLeaseLostError) {
				logger.error(
					"Session storage thread: another holder took the lease of a dead client's session; its spooled entries were not written",
					{ client, path, entries, attempt, err },
				);
				return "lost";
			}
			if (adoptionDeadline !== undefined && performance.now() >= adoptionDeadline) {
				logger.error(
					"Session storage thread: the store refused a dead client's spooled entries until exit; they were not written",
					{ client, path, entries, err },
				);
				return "held";
			}
			logger.warn("Session storage thread: the store refused a dead client's spooled entries; retrying", {
				client,
				path,
				entries,
				attempt,
				retryMs: delayMs,
				err,
			});
			const { promise: timer, resolve } = Promise.withResolvers<void>();
			const handle = setTimeout(resolve, delayMs);
			await Promise.race([timer, wakeAdoptions.promise]);
			clearTimeout(handle);
			delayMs = Math.min(delayMs * 2, ADOPT_RETRY_MAX_MS);
		}
	}
}

/**
 * The client is gone: admit nothing more from it, then give back everything it took. A client with spooled entries
 * hands its claims and path holds to a takeover in one step, before anything awaits; the takeover writes the entries
 * once the client's writers closed, and only then gives the claims and holds back. A call it sent in a wait of its
 * own that this thread still serves lost its timer with the client: it is this thread's own wait from now on.
 */
function closePeer(client: string): Promise<void> {
	const peer = peers.get(client);
	if (!peer) return Promise.resolve();
	peer.closed = true;
	peers.delete(client);
	peer.link.close(`client ${client} closed`);
	for (const wait of peer.waits.values()) wait.adopt();
	// What it set in the shared coordination ends with it (an append or a copy it ran will not finish).
	for (const [slot, entry] of [...coordination]) if (entry.client === client) clearCoordination(slot);
	const pending = peer.spool.pendingPaths();
	const claims = [...peer.claims];
	const holds = [...peer.holds];
	peer.claims.clear();
	peer.holds.clear();
	const outcomes = new Map(pending.map(path => [path, Promise.withResolvers<SpoolOutcome>()]));
	for (const [path, outcome] of outcomes) adoptions.set(path, outcome.promise);
	const takeover = (async () => {
		for (const iterator of peer.iterators) await iterator.end().catch(() => {});
		for (const writer of peer.writers) {
			try {
				await writer.close();
			} catch (err) {
				logger.warn("Session storage thread: a closed client's writer failed to close", { client, err });
			}
		}
		peer.writers.clear();
		await Promise.all(
			[...outcomes].map(async ([path, outcome]) => {
				let result: SpoolOutcome = "held";
				try {
					result = await adopt(client, peer.spool, path);
				} catch (err) {
					// The adoption itself failed (not the store refusing, which `adopt` retries): end it anyway.
					// A path left in `adoptions` holds every later call of every client that names it.
					logger.error("Session storage thread: a dead client's adoption failed; its entries were not written", {
						client,
						path,
						err,
					});
				} finally {
					adoptionOutcomes[result]++;
					peer.spool.forget(path);
					if (adoptions.get(path) === outcome.promise) adoptions.delete(path);
					outcome.resolve(result);
				}
			}),
		);
		for (const [path, count] of holds) {
			for (let i = 0; i < count; i++) store?.releasePath?.(path);
		}
		for (const release of claims) {
			try {
				release();
			} catch (err) {
				logger.warn("Session storage thread: a closed client's claim failed to release", { client, err });
			}
		}
	})().catch(err => logger.error("Session storage thread: a closed client's takeover failed", { client, err }));
	peer.takeover = takeover;
	takeovers.add(takeover);
	void takeover.then(() => takeovers.delete(takeover));
	return takeover;
}

function capabilities(s: SessionStorage): StorageCapabilities {
	const methods = [...STORAGE_SYNC_METHODS, ...STORAGE_ASYNC_METHODS, ...STORAGE_SPECIAL_METHODS].filter(
		name => typeof Reflect.get(s, name) === "function",
	);
	const tier = s.blobTier;
	const blobTierMethods = tier
		? ["referencesComplete", "markReferencesComplete", "backfillReferences", "referenced"].filter(
				name => typeof Reflect.get(tier, name) === "function",
			)
		: [];
	return { methods, defersSyncPublish: s.defersSyncPublish === true, blobTier: tier !== undefined, blobTierMethods };
}

async function open(init: StorageThreadInit): Promise<void> {
	death = new Int32Array(init.death);
	const { dsn, poolMax, idleTimeoutSeconds, createTable, openOnFirstUse, source, dsnFile } = init.options;
	let ready: StorageThreadReady;
	try {
		const client = new SQL(dsn, { max: poolMax, idleTimeout: idleTimeoutSeconds });
		const options = { client, claims: true, createTable };
		store = openOnFirstUse
			? // The user reads the configuration's refusal, the same one a store on their own thread reports.
				SqlSessionStorage.createOnFirstUse(options, err => sessionOpenFailure(source, dsnFile, err))
			: await SqlSessionStorage.create(options).catch(err => {
					void client.end().catch(() => undefined);
					throw err;
				});
		ready = { type: "session-storage-ready", capabilities: capabilities(store) };
	} catch (err) {
		// Fix 4: main reads the driver's class and its fields (the SQLSTATE among them) off this error, so the
		// copy that crosses keeps them (`./storage-thread-errors`).
		ready = { type: "session-storage-failed", error: describeThreadError(err) };
	}
	if (store) for (const ends of pendingClients.splice(0)) addPeer(ends);
	port.postMessage(ready);
}

let started = false;
function onMessage(message: unknown): void {
	if (typeof message !== "object" || message === null) return;
	const type = Reflect.get(message, "type");
	if (!started) {
		if (type !== "session-storage-init") return;
		started = true;
		void open(message as StorageThreadInit);
		return;
	}
	if (type === "session-storage-client") {
		const ends = message as StorageServerEnds;
		if (store) addPeer(ends);
		else pendingClients.push(ends);
	} else if (type === "session-storage-client-closed") {
		void closePeer((message as StorageClientClosed).client);
	}
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(onMessage);
else port.on("message", onMessage);
