/**
 * The session storage thread (a Bun worker started by `./storage-thread-host`).
 *
 * It opens the process's one PostgreSQL or MySQL/MariaDB session store exactly as main opened it before (same client
 * options, claims on, `createTable`, deferred open for `--no-session`) and serves one `RpcLink` per client: main's,
 * and one per subagent worker, each over a `MessageChannel` of its own (`./storage-thread-protocol`). The store's
 * pool, claims, lease heartbeat, index and per-path write order all live here, so a busy main thread or worker delays
 * neither the heartbeat nor another thread's writes.
 *
 * Per client it keeps the resources the client took (writers, claims, path holds, open iterators) and the entries its
 * managers made that no read of the store has shown yet (its spool, `./storage-thread-spool`). When main says a client
 * is gone (its worker ended), the client's link is closed first, so nothing new is admitted, then its open writers
 * are closed (their accepted appends are in the store's queue already and land), its iterators are ended, its
 * spooled entries are written after what the store holds (the takeover), and only then are its holds dropped and its
 * claims released.
 *
 * It also keeps what the session managers of main and of every worker share (`SessionStorage.coordination`): the
 * appends and move-offs still running, by path, and the events one thread publishes to the others.
 *
 * Its own fatal error path sets the shared death word before the thread ends, so a client blocked in a synchronous
 * call stops at once; main then ends the process (R-death, see the host).
 */
import "../thread/worker-log-install";
import { parentPort } from "node:worker_threads";
import { logger, postmortem, toError } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { SQL } from "bun";
import { type RpcFrame, RpcLink, rpcSync } from "../thread/rpc";
import type { SessionBlobTier } from "./blob-store";
import { sessionOpenFailure } from "./session-open-failure";
import {
	type SessionStorage,
	type SessionStorageWriter,
	SessionLeaseLostError,
	SessionWriteConflictError,
	SessionWriteRefusalsError,
	type TranscriptDirectorySnapshot,
} from "./session-storage";
import { SqlSessionStorage } from "./sql-session-storage";
import { describeThreadError } from "./storage-thread-errors";
import {
	BLOB_TIER_OPTIONAL_METHODS,
	carriedRefusalId,
	carryRefusalId,
	carryRefusalPath,
	isStorageOwnerToken,
	STORAGE_ASYNC_METHODS,
	STORAGE_BLOB_TIER_KIND,
	STORAGE_ITERATOR_KIND,
	STORAGE_MIRRORED_METHODS,
	STORAGE_SNAPSHOT_KIND,
	STORAGE_SYNC_METHODS,
	STORAGE_UNSERVED_METHODS,
	STORAGE_WRITER_KIND,
	type StorageBlobTierProtocol,
	type StorageCapabilities,
	type StorageClientApi,
	type StorageClientClosed,
	type StorageGuardWord,
	type StorageIteratorProtocol,
	type StorageServerApi,
	type StorageServerEnds,
	type StorageSnapshotProtocol,
	type StorageThreadInit,
	type StorageThreadReady,
	type StorageWriterProtocol,
} from "./storage-thread-protocol";
import { ClientSpool, type SpoolOutcome } from "./storage-thread-spool";

if (!parentPort) throw new Error("storage-thread-entry: missing parentPort");
const port = parentPort;

type ServerLink = RpcLink<StorageServerApi, StorageClientApi>;

/** A copy of `data`'s bytes alone: a view would clone its whole backing buffer across the port. */
const toBytes = (data: Uint8Array): Uint8Array => new Uint8Array(data);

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
		if (result.done) {
			this.#finish();
			return { done: true };
		}
		const value: unknown = result.value;
		return { done: false, value: value instanceof Uint8Array ? toBytes(value) : value };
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
	readonly writers: Set<SessionStorageWriter>;
	/** Each claim's idempotent release, until it ran. */
	readonly claims: Set<() => void>;
	readonly holds: Map<string, number>;
	readonly iterators: Set<ExportedIterator>;
	/** Entries this client's managers made and no read-back of this thread has shown yet (`./storage-thread-spool`). */
	readonly spool: ClientSpool;
	/** The path each of its writers appends to. */
	readonly writerPaths: WeakMap<SessionStorageWriter, string>;
	/** Set when this client's close began: a claim it acquires after that is given back at once. */
	closed: boolean;
	/** The object this thread passes the store for each of this client's pin owners, by the client's number. */
	readonly owners: Map<number, WeakRef<object>>;
}

let death: Int32Array | undefined;
let store: SessionStorage | undefined;
const peers = new Map<string, Peer>();
const pendingClients: StorageServerEnds[] = [];
const writers = new WeakSet<object>();
const snapshots = new WeakSet<object>();
/** What the managers of every client share, by `table\0key`: each value with the client that set it. */
const coordination = new Map<string, { value: unknown; client: string }>();
/** Waiters of `coordWhenClear`, by `table\0key`. */
const coordinationWaiters = new Map<string, Set<() => void>>();

/**
 * Drops a client's owner number once the store holds nothing of its object: no pin and no open writer keys anything
 * by it then, so a later call with that number gets a new object and nothing can tell the two apart.
 */
const ownerCleanup = new FinalizationRegistry<{
	owners: Map<number, WeakRef<object>>;
	token: number;
	ref: WeakRef<object>;
}>(({ owners, token, ref }) => {
	if (owners.get(token) === ref) owners.delete(token);
});

/** The object that stands for `peer`'s pin owner `token` on this thread: one object per number while it lives. */
function ownerOf(peer: Peer, token: number): object {
	const known = peer.owners.get(token)?.deref();
	if (known) return known;
	const owner = Object.freeze({ client: peer.client, ownerToken: token });
	const ref = new WeakRef<object>(owner);
	peer.owners.set(token, ref);
	ownerCleanup.register(owner, { owners: peer.owners, token, ref });
	return owner;
}

/**
 * `args` as the store takes them from `peer`: each pin owner the client sent as its number
 * ({@link StorageOwnerToken}), an argument or the `pinOwner` of an options argument, is the object that stands for it.
 */
function ownersFromWire(peer: Peer, args: unknown[]): unknown[] {
	let mapped: unknown[] | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		let next = arg;
		if (isStorageOwnerToken(arg)) next = ownerOf(peer, arg.ownerToken);
		else if (typeof arg === "object" && arg !== null && !Array.isArray(arg)) {
			const pinOwner: unknown = Reflect.get(arg, "pinOwner");
			if (isStorageOwnerToken(pinOwner)) next = { ...arg, pinOwner: ownerOf(peer, pinOwner.ownerToken) };
		}
		if (next !== arg) (mapped ??= args.slice())[i] = next;
	}
	return mapped ?? args;
}

/** Each pinned refusal sent to a client, by the number its copy carries ({@link markPinnedRefusal}). */
const sentRefusals = new Map<number, WeakRef<SessionWriteConflictError>>();
const refusalCleanup = new FinalizationRegistry<number>(id => sentRefusals.delete(id));
let nextRefusalId = 1;

/**
 * `error`, on its way to a client: a pinned refusal ({@link SessionWriteConflictError.pinned}) carries this thread's
 * number for it, so the client's copy can name the refusal the store recorded
 * ({@link SessionStorage.dropRecoveredRefusal}). Any other error crosses as it is.
 */
function markPinnedRefusal<T>(error: T): T {
	if (!(error instanceof SessionWriteConflictError) || !error.pinned || carriedRefusalId(error) !== undefined) {
		return error;
	}
	const id = nextRefusalId++;
	if (!carryRefusalId(error, id)) return error;
	sentRefusals.set(id, new WeakRef(error));
	refusalCleanup.register(error, id);
	return error;
}

/** `run`'s result for a client: a pinned refusal it throws or rejects with is marked ({@link markPinnedRefusal}). */
function marked<T>(run: () => T): T {
	let result: T;
	try {
		result = run();
	} catch (error) {
		throw markPinnedRefusal(error);
	}
	if (!(result instanceof Promise)) return markPinnedRefusal(result);
	return result.catch((error: unknown) => {
		throw markPinnedRefusal(error);
	}) as T;
}

/** Drop `slot` from the shared coordination and wake whoever waits for it to clear. */
function clearCoordination(slot: string): void {
	coordination.delete(slot);
	const waiters = coordinationWaiters.get(slot);
	coordinationWaiters.delete(slot);
	for (const wake of waiters ?? []) wake();
}

/** A whole body as text: a string, or the lines a `writeLines*` call sends. */
function bodyText(body: unknown): string {
	if (typeof body === "string") return body;
	const lines = body as Iterable<string | Uint8Array>;
	const decoder = new TextDecoder();
	let text = "";
	for (const line of lines) text += typeof line === "string" ? line : decoder.decode(line);
	return text;
}

/** Set the death word, which every client's sync wait reads on each slice of its wait; this thread's fatal path. */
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
	// As main treats one (`postmortem`'s own handler): a rejection of a cleanup that was expected to lose its race is a
	// warning. Any other unhandled rejection here is a store fault, and the thread ends loudly (the `error` listener
	// above sets the death word; main then ends the process).
	if (postmortem.isExpectedCleanupError(reason)) {
		logger.warn("Session storage thread: ignoring an expected cleanup rejection", { err: reason });
		return;
	}
	throw reason;
});

/** A claim's release as the client receives it: synchronous for the client, idempotent, dropped from the peer's table. */
function trackClaim(peer: Peer, release: () => void): () => void {
	let released = false;
	const once = rpcSync((): void => {
		if (released) return;
		released = true;
		peer.claims.delete(once);
		release();
	});
	// An acquisition that finished after its client's close took a lease row and the store's writer slot, and no one
	// is left to give them back: give them back now, as the close gave back the claims it found.
	if (peer.closed) {
		releaseQuietly(peer.client, once);
		return once;
	}
	peer.claims.add(once);
	return once;
}

/** Give back a claim of a client that is gone; the release is idempotent. */
function releaseQuietly(client: string, release: () => void): void {
	try {
		release();
	} catch (err) {
		logger.warn("Session storage thread: a closed client's claim failed to release", { client, err });
	}
}

/** A writer's error callback, as the client that opened the writer passed it: a call across that client's link. */
type WriterOnError = (error: Error) => unknown;

/**
 * The writer's `onError` for `peer`: it tells the client that opened the writer, as a notification. Once that client is
 * gone the call to it rejects; the rejection is logged here, never left unhandled (that would end the thread and every
 * client's store), and the writer keeps the refusal for its own next call.
 */
function tellWriterError(peer: Peer, path: string, onError: WriterOnError): (error: Error) => void {
	const undelivered = (delivery: unknown, refusal: Error): void => {
		logger.warn("Session storage thread: a writer's error could not reach its client; the writer keeps it", {
			client: peer.client,
			path,
			refusal: refusal.message,
			err: delivery,
		});
	};
	return error => {
		try {
			void Promise.resolve(onError(markPinnedRefusal(error))).catch((delivery: unknown) =>
				undelivered(delivery, error),
			);
		} catch (delivery) {
			undelivered(delivery, error);
		}
	};
}

/** Run `method` of the store for `peer` with `args`, adapting the members whose values cannot cross as they are. */
function dispatch(peer: Peer, method: string, wireArgs: unknown[]): unknown {
	const args = ownersFromWire(peer, wireArgs);
	const s = store;
	if (!s) throw new Error("session storage thread: the store is not open");
	const fn = Reflect.get(s, method);
	if (typeof fn !== "function") throw new Error(`session storage thread: the store has no ${method}`);
	switch (method) {
		case "dropRecoveredRefusal": {
			// The client sends the number its copy of the refusal carried; the store forgets the refusal it recorded.
			// A number this thread never sent, or one whose refusal is gone, names no record: as on a direct store, a
			// refusal the store does not hold is forgotten by nothing.
			const [id] = args as [number | undefined];
			const refusal = id === undefined ? undefined : sentRefusals.get(id)?.deref();
			if (refusal) fn.call(s, refusal);
			return undefined;
		}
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
							// The store refused this body because the content it stated is not the stored one. The
							// refusal is its writer's answer; no takeover may write it over the session the store holds.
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
				// As above: a refused body is never replayed by a takeover.
				if (err instanceof SessionWriteConflictError) peer.spool.refuseBody(path, text);
				throw err;
			}
			void peer.spool.prune(s, path, 0);
			return result;
		}
		case "deleteSessionWithArtifacts":
		case "unlink":
			return dropPath(s, String(args[0]), async () => fn.apply(s, args));
		case "openWriter": {
			const [path, options] = args as [string, (Record<string, unknown> & { onError?: WriterOnError }) | undefined];
			const onError = options?.onError;
			const writer = (
				onError
					? fn.call(s, path, { ...options, onError: tellWriterError(peer, path, onError) })
					: fn.apply(s, args)
			) as SessionStorageWriter;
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
			return new ExportedIterator(fn.apply(s, args) as AsyncIterable<unknown>, peer);
		case "waitForAppendAdmission":
			return (fn.apply(s, args) as Promise<void> | undefined) ?? undefined;
		case "drainSessions": {
			// `files` is the caller's callback, which no port carries: the client sends the list it returned.
			const [files] = args as [string[]];
			return fn.call(s, () => files);
		}
		default:
			if (STORAGE_SYNC_METHODS.has(method) || STORAGE_ASYNC_METHODS.has(method)) return fn.apply(s, args);
			throw new Error(`session storage thread: ${method} is not served`);
	}
}

/** How many dropped paths the thread remembers (a long run drops many; only a pending write of one can bring it back). */
const DROPPED_PATHS_KEPT = 256;
/** Paths a session was dropped from: every spooled write of one is forgotten, and a later one is refused. */
const droppedPaths = new Set<string>();
/** Drops in flight, by path: each settles once the store answered the drop and the thread read its outcome. */
const pendingDrops = new Map<string, Promise<void>>();
/** Write refusals a client's drain took after that client closed: no reply carries them, so the exit reports them. */
const unreportedRefusals: { path: string | undefined; message: string }[] = [];
/** Drains of the clients in flight, each settled once its answer was read (see {@link unreportedRefusals}). */
const clientDrains = new Set<Promise<void>>();

/** Keep each refusal `error` names for the exit's outcome: a closed client's drain of `drained` took them. */
function noteUnreportedRefusal(error: unknown, drained: string | undefined): void {
	const failures =
		error instanceof SessionWriteRefusalsError
			? error.failures.map(failure => ({ path: failure.path, message: failure.error.message }))
			: [{ path: store?.refusalPath?.(error, drained), message: toError(error).message }];
	unreportedRefusals.push(...failures);
	logger.warn("Session storage thread: a closed client's drain took write refusals; the exit reports them", {
		drained,
		refused: failures,
	});
}

/** Record that `path`'s session was dropped, and forget what every client spooled for it. */
function notePathDropped(path: string): void {
	droppedPaths.delete(path);
	droppedPaths.add(path);
	for (const oldest of droppedPaths) {
		if (droppedPaths.size <= DROPPED_PATHS_KEPT) break;
		droppedPaths.delete(oldest);
	}
	for (const peer of peers.values()) peer.spool.forget(path);
}

/**
 * Run `drop`, an unlink or a delete of `path`'s session. The drop wins over every write of this path a client still
 * has spooled (an adoption that wrote them after it would bring the session back), but only once the transcript is
 * gone: a drop the store refused keeps what the clients' spools accepted, and a delete that removed the transcript
 * and then failed (on its artifacts) drops them. While the drop runs, a new entry of the path is not kept and an
 * adoption of it waits for the outcome.
 */
async function dropPath(s: SessionStorage, path: string, drop: () => Promise<unknown>): Promise<unknown> {
	const settled = Promise.withResolvers<void>();
	pendingDrops.set(path, settled.promise);
	try {
		const result = await drop();
		notePathDropped(path);
		return result;
	} catch (error) {
		if (await transcriptGone(s, path)) notePathDropped(path);
		throw error;
	} finally {
		if (pendingDrops.get(path) === settled.promise) pendingDrops.delete(path);
		settled.resolve();
	}
}

/** Whether the store no longer holds `path`, read again from the store; `false` when that read fails. */
async function transcriptGone(s: SessionStorage, path: string): Promise<boolean> {
	try {
		await s.refresh?.({ paths: [path] });
		return !(await s.exists(path));
	} catch (err) {
		logger.warn("Session storage thread: a failed drop's outcome could not be read; spooled entries stay", {
			path,
			err,
		});
		return false;
	}
}

/** Bounded wait: `true` when `work` settled first and resolved, `false` on rejection or at the bound. */
async function within(work: Promise<unknown>, boundMs: number): Promise<boolean> {
	return (await withinValue(work, boundMs)) !== TIMED_OUT_OR_FAILED;
}

/** What {@link withinValue} answers for work that rejected or did not settle within its bound. */
const TIMED_OUT_OR_FAILED: unique symbol = Symbol("timed out or failed");

/** Bounded wait for `work`'s value: {@link TIMED_OUT_OR_FAILED} on rejection or at the bound (at once for none left). */
async function withinValue<T>(work: Promise<T>, boundMs: number): Promise<T | typeof TIMED_OUT_OR_FAILED> {
	const { promise: bound, resolve } = Promise.withResolvers<typeof TIMED_OUT_OR_FAILED>();
	const timer = setTimeout(() => resolve(TIMED_OUT_OR_FAILED), Math.max(0, boundMs));
	try {
		return await Promise.race([work.catch((): typeof TIMED_OUT_OR_FAILED => TIMED_OUT_OR_FAILED), bound]);
	} finally {
		clearTimeout(timer);
	}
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
		writers: new Set(),
		claims: new Set(),
		holds: new Map(),
		iterators: new Set(),
		spool: new ClientSpool(),
		writerPaths: new WeakMap(),
		owners: new Map(),
		closed: false,
	};
	link.exportClass<SessionStorageWriter, StorageWriterProtocol>(
		STORAGE_WRITER_KIND,
		(v): v is SessionStorageWriter => typeof v === "object" && v !== null && writers.has(v),
		{
			// A pinned refusal crosses with this thread's number for it (see {@link markPinnedRefusal}).
			appendSync: (w, line) => marked(() => w.appendSync?.(line)),
			append: (w, line) => marked(() => w.append(line)),
			flush: w => {
				const flushed = marked(() => w.flush());
				// A confirmed flush past the spool's size bound reads the path back and drops what it shows.
				const path = peer.writerPaths.get(w);
				const s = store;
				if (path !== undefined && s && peer.spool.has(path)) {
					void flushed.then(() => peer.spool.prune(s, path)).catch(() => {});
				}
				return flushed;
			},
			flushSync: w => marked(() => w.flushSync?.()),
			isOpen: w => w.isOpen(),
			removedWithDirectory: w => w.removedWithDirectory?.() ?? false,
			close: async w => {
				try {
					await marked(() => w.close());
				} finally {
					peer.writers.delete(w);
					// The manager closed the writer: read the path back, and drop what the store shows.
					const path = peer.writerPaths.get(w);
					const s = store;
					if (path !== undefined && s && peer.spool.has(path)) void peer.spool.prune(s, path, 0);
				}
			},
			getError: w => markPinnedRefusal(w.getError()),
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
	link.handle("op", (method, args) => {
		// The store keys its `refusalPath` answer by the error object, which never reaches the client: the answer goes
		// with the error ({@link carryRefusalPath}), asked for the path of a drain call.
		const drained = method === "drain" && typeof args[0] === "string" ? args[0] : undefined;
		const carry = (error: unknown): never => {
			const s = store;
			const sent = markPinnedRefusal(error);
			throw s ? carryRefusalPath(s, sent, drained) : sent;
		};
		const run = (): unknown => {
			// A same-path call (a revive of the session) waits for the adoption of a dead client's spooled entries.
			if (adoptions.size > 0 && STORAGE_ASYNC_METHODS.has(method)) {
				for (const arg of args) {
					const adoption = typeof arg === "string" ? adoptions.get(arg) : undefined;
					if (adoption) return adoption.then(() => dispatch(peer, method, args));
				}
			}
			return dispatch(peer, method, args);
		};
		let result: unknown;
		try {
			result = run();
		} catch (error) {
			carry(error);
		}
		if (!(result instanceof Promise)) return result;
		if (method !== "drain") return result.catch(carry);
		const answered = result.catch((error: unknown) => {
			// The drain took this refusal out of the store's record: once its client closed, the reply reaches no one,
			// so the exit's outcome reports it.
			if (peer.closed) noteUnreportedRefusal(error, drained);
			return carry(error);
		});
		const settled = answered.then(
			() => {},
			() => {},
		);
		clientDrains.add(settled);
		void settled.then(() => clientDrains.delete(settled));
		return answered;
	});
	link.handle("spoolAccept", (path, entries, prefix, materialize) => {
		// An entry a manager made while its session was being dropped belongs to no stored session: the client hears
		// that the thread did not keep it.
		if (droppedPaths.has(path) || pendingDrops.has(path)) return false;
		peer.spool.accept(path, entries, prefix, materialize);
		return true;
	});
	link.handle("admissionPending", () => {
		const pending = store?.waitForAppendAdmission?.();
		pending?.catch(() => {});
		return pending !== undefined;
	});
	link.handle("drainAndRelease", async boundMs => {
		const s = store;
		if (!s) return { drained: true, released: true, spool: { ...adoptionOutcomes, heldPaths: [] }, refused: [] };
		// One bound for every step, so the outcome comes back within it and main's own exit hold, which is that bound
		// and the time to send the outcome (STORAGE_EXIT_REPORT_MS), never ends first.
		const deadline = performance.now() + boundMs;
		const left = (): number => deadline - performance.now();
		// R-exit: every other client is gone or going (the pool ended its workers): close each here, in this order,
		// so its spooled entries are adopted before the drain, whatever order main's messages arrive in.
		for (const other of peers.keys()) if (other !== peer.client) void closePeer(other);
		// The takeovers get half of the bound, and the steps after them the rest: an adoption the store holds leaves the
		// drain time, and one still writing when the takeovers' share ends is counted once (see `heldPaths` below).
		const adoptionShareMs = Math.max(0, left()) / 2;
		adoptionDeadline = performance.now() + adoptionShareMs;
		const wake = setTimeout(() => wakeAdoptions.resolve(), adoptionShareMs);
		const adopted = await within(Promise.all(takeovers), adoptionShareMs);
		clearTimeout(wake);
		wakeAdoptions.resolve();
		// Every write refusal the drain takes, with its key: the drain takes each out of the store's record, so one
		// not returned here would be reported to nobody.
		const refused: { path: string | undefined; message: string }[] = [];
		const drainTaking = (): Promise<void> =>
			s.drain().catch((error: unknown) => {
				const failures =
					error instanceof SessionWriteRefusalsError
						? error.failures
						: [{ path: s.refusalPath?.(error), error: toError(error) }];
				for (const failure of failures) refused.push({ path: failure.path, message: failure.error.message });
				logger.warn("Session storage thread: the exit drain took write failures", { refused });
				throw error;
			});
		const drained = await within(drainTaking(), left());
		// Released only when the store confirmed it: a store whose release answers `false` (a lease row it could not
		// delete in its bound) or fails reads as not released; one that answers nothing reads as released.
		const released = s.releaseHeldClaims
			? await withinValue(s.releaseHeldClaims(), left()).then(
					answer => answer !== TIMED_OUT_OR_FAILED && answer !== false,
				)
			: true;
		// A write still on the wire when the drain settled (a closed client's) can be refused while the claims are
		// released: a second drain takes that refusal too, so the outcome never reads clean over it.
		const settled = await within(drainTaking(), left());
		// A closed client's drain still waiting can take a refusal no reply carries: wait for those drains within the
		// bound, then report what each took.
		await within(Promise.all(clientDrains), left());
		const unreported = unreportedRefusals.splice(0);
		refused.push(...unreported);
		// Read now, with the outcomes: a path still adopting when the takeovers were waited for may have been written
		// during the drain, and counting the snapshot before it would report it both held and confirmed.
		const heldPaths = [...adoptions.keys()];
		const spool = { ...adoptionOutcomes, held: adoptionOutcomes.held + heldPaths.length, heldPaths };
		return { drained: drained && settled && adopted && unreported.length === 0, released, spool, refused };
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

/**
 * Write a dead client's spooled entries on `path` (see `ClientSpool.settle`); while the store refuses, try again on a
 * timer with backoff, until it accepts or the exit coordinator's bound passes.
 */
async function adopt(client: string, spool: ClientSpool, path: string): Promise<SpoolOutcome> {
	let delayMs = ADOPT_RETRY_FIRST_MS;
	for (let attempt = 1; ; attempt++) {
		// A drop of the path in flight decides first: it drops these entries only if it removed the transcript.
		await pendingDrops.get(path);
		const entries = spool.pendingCount(path);
		// The session was dropped: writing these entries would make the store hold it again.
		if (droppedPaths.has(path)) {
			logger.info(
				"Session storage thread: a dead client's session was dropped; its spooled entries were not written",
				{
					client,
					path,
					entries,
				},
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
				});
			}
			return outcome;
		} catch (err) {
			// Another holder took the session's lease over, so this store will never write these entries: a retry here
			// would hold the path's adoption open, and with it every call of every client that names it.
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
 * The client is gone: admit nothing more from it, then give back everything it took. Its claims and path holds pass
 * to a takeover in one step, before anything awaits: the takeover ends its iterators, closes its writers (their
 * accepted appends are in the store's queue and land), writes its spooled entries after what the store holds, and
 * only then gives the holds and claims back.
 */
function closePeer(client: string): Promise<void> {
	const peer = peers.get(client);
	if (!peer) return Promise.resolve();
	peer.closed = true;
	peers.delete(client);
	peer.link.close(`client ${client} closed`);
	// What it set in the shared coordination ends with it (an append or a copy it ran will not finish).
	for (const [slot, entry] of coordination) if (entry.client === client) clearCoordination(slot);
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
					// The adoption itself failed (not the store refusing, which `adopt` retries): end it anyway. A path
					// left in `adoptions` holds every later call of every client that names it.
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
		for (const release of claims) releaseQuietly(client, release);
	})().catch(err => logger.error("Session storage thread: a closed client's takeover failed", { client, err }));
	takeovers.add(takeover);
	void takeover.then(() => takeovers.delete(takeover));
	return takeover;
}

/** The opened store's optional members and flags, which every client mirrors. */
function capabilities(s: SessionStorage): StorageCapabilities {
	for (const name of STORAGE_UNSERVED_METHODS) {
		if (typeof Reflect.get(s, name) === "function") {
			throw new Error(`session storage thread: the store has ${name}, which no client of the thread can call`);
		}
	}
	const methods = STORAGE_MIRRORED_METHODS.filter(name => typeof Reflect.get(s, name) === "function");
	const tier = s.blobTier;
	const blobTierMethods = tier
		? BLOB_TIER_OPTIONAL_METHODS.filter(name => typeof Reflect.get(tier, name) === "function")
		: [];
	return {
		methods,
		defersSyncPublish: s.defersSyncPublish === true,
		idLookupFallback: s.idLookupFallback,
		comparesTags: s.comparesTags === true,
		blobTier: tier !== undefined,
		blobTierMethods,
	};
}

async function open(init: StorageThreadInit): Promise<void> {
	death = new Int32Array(init.death);
	const { dsn, poolMax, idleTimeoutSeconds, createTable, openOnFirstUse, source, dsnFile } = init.options;
	let ready: StorageThreadReady;
	try {
		const client = new SQL(dsn, { max: poolMax, idleTimeout: idleTimeoutSeconds });
		const options = { client, claims: true, createTable };
		const opened = openOnFirstUse
			? // The user reads the configuration's refusal, the same one a store on their own thread reports.
				SqlSessionStorage.createOnFirstUse(options, err => sessionOpenFailure(source, dsnFile, err))
			: await SqlSessionStorage.create(options).catch(err => {
					void client.end().catch(() => undefined);
					throw err;
				});
		ready = { type: "session-storage-ready", capabilities: capabilities(opened) };
		store = opened;
	} catch (err) {
		// Main reads the driver's class and its fields (the SQLSTATE among them) off this error, so the copy that
		// crosses keeps them (`./storage-thread-errors`).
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
