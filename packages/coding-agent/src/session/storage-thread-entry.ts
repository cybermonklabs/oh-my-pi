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
 * managers made that no read of the store has shown yet, with the whole-body writes it sent that are still unresolved
 * (its spool, `./storage-thread-spool`). When main says a client is gone (its worker ended), the client's link is
 * closed first, so nothing new is admitted, and every path its takeover depends on is held before anything awaits
 * (`closePeer`). Then its open writers are closed (their accepted appends are in the store's queue already and land),
 * its iterators are ended, its spooled entries are written after what the store holds once the writes they depend on
 * were answered (the takeover), and only then are its holds dropped and its claims released.
 *
 * Per path it keeps a record every client shares (`PathRecord`): the transcript generation spooled work belongs to,
 * the drops in flight or unread, and the takeovers holding the path.
 *
 * It also keeps what the session managers of main and of every worker share (`SessionStorage.coordination`): the
 * appends and move-offs still running, by path, and the events one thread publishes to the others.
 *
 * Its own fatal error path sets the shared death word before the thread ends, so a client blocked in a synchronous
 * call stops at once; main then ends the process (R-death, see the host).
 */
import "../thread/worker-log-install";
import { parentPort } from "node:worker_threads";
import { isEnoent, logger, postmortem, toError } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { SQL } from "bun";
import { RpcClosedError, type RpcFrame, RpcLink, rpcSync } from "../thread/rpc";
import type { SessionBlobTier } from "./blob-store";
import { sessionOpenFailure } from "./session-open-failure";
import {
	SessionArtifactsRemovalError,
	type SessionCoordinationValue,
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
	carryRefusalPath,
	STORAGE_ASYNC_METHODS,
	STORAGE_BLOB_TIER_KIND,
	STORAGE_ITERATOR_KIND,
	STORAGE_MIRRORED_METHODS,
	STORAGE_SNAPSHOT_KIND,
	STORAGE_SYNC_METHODS,
	STORAGE_UNSERVED_METHODS,
	STORAGE_WRITER_KIND,
	storagePathArguments,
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
import { type BodyAnswer, ClientSpool, type SpoolOutcome, transcriptSession } from "./storage-thread-spool";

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
	/**
	 * Entries this client's managers made and no read-back of this thread has shown yet, and its whole-body writes still
	 * unresolved (`./storage-thread-spool`).
	 */
	readonly spool: ClientSpool;
	/** The path each of its writers appends to. */
	readonly writerPaths: WeakMap<SessionStorageWriter, string>;
	/** Set when this client's close began: a claim it acquires after that is given back at once. */
	closed: boolean;
}

let death: Int32Array | undefined;
let store: SessionStorage | undefined;
const peers = new Map<string, Peer>();
const pendingClients: StorageServerEnds[] = [];
const writers = new WeakSet<object>();
const snapshots = new WeakSet<object>();
/** What the managers of every client share, by `table\0key`: each value with the client that set it. */
const coordination = new Map<string, { value: SessionCoordinationValue; client: string }>();
/** Waiters of `coordWhenClear`, by `table\0key`. */
const coordinationWaiters = new Map<string, Set<() => void>>();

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
			void Promise.resolve(onError(error)).catch((delivery: unknown) => undelivered(delivery, error));
		} catch (delivery) {
			undelivered(delivery, error);
		}
	};
}

/** The store's answer to a synchronous whole-body write: its queued publish, confirmed (`confirmWrites`) or not. */
function queuedAnswer(s: SessionStorage, path: string): Promise<BodyAnswer> {
	const confirmed = s.confirmWrites?.(path) ?? Promise.resolve();
	// A failed confirmation may still have published the body: the attempt's read of the path decides either way.
	return confirmed.then(
		(): BodyAnswer => "answered",
		(): BodyAnswer => "answered",
	);
}

/** Run `method` of the store for `peer` with `args`, adapting the members whose values cannot cross as they are. */
function dispatch(peer: Peer, method: string, args: unknown[]): unknown {
	// A call that waited (for a takeover holding a path it names) enters the store only while its client is there: one
	// whose client closed meanwhile would run after that client's takeover, over what the takeover wrote. Its caller
	// already had the link's close as its answer.
	if (peer.closed) throw RpcClosedError.forLink(peer.link.name, `client ${peer.client} closed before the call ran`);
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
			const { guard, ...rest } = options ?? {};
			const fence =
				typeof rest.expectedSize === "number" || rest.expectedSize === null ? rest.expectedSize : undefined;
			// Each whole body is an attempt of its own, which its own answer settles (`./storage-thread-spool`).
			const attempt = peer.spool.stage(path, () => bodyText(body), generationOf(path), fence, guard !== undefined);
			// The guard's last answer to the store: one it read false publishes nothing (the target stays untouched).
			let guardRefused = false;
			const commitGuard = (): boolean => {
				const open = guard !== undefined && Atomics.load(guard.word, 0) === 1;
				guardRefused = !open;
				return open;
			};
			const written = (
				guard ? fn.call(s, path, body, { ...rest, commitGuard }) : fn.call(s, path, body, options)
			) as Promise<void>;
			if (attempt) {
				// The caller's guard stopped the publish (the caller cancelled this body), or the store refused it
				// because the content it stated is not the stored one: the attempt retires, and every entry stays on its
				// path. Any other answer is read back at the path.
				const answer = written.then(
					(): BodyAnswer => (guardRefused ? "refused" : "answered"),
					(err: unknown): BodyAnswer => (err instanceof SessionWriteConflictError ? "refused" : "answered"),
				);
				void peer.spool.answer(attempt, answer, s);
			}
			return written;
		}
		case "writeTextSync":
		case "writeLinesSync": {
			const [path, body, options] = args as [string, unknown, { expectedSize?: number | null } | undefined];
			// A takeover holding the path refuses its own write past this one, whose publish the store queues now,
			// and reads the path again (see `closePeer`): this thread never waits inside a synchronous call.
			const record = records.get(path);
			if (record?.held) record.admitted++;
			const attempt = peer.spool.stage(path, () => bodyText(body), generationOf(path), options?.expectedSize, false);
			let result: unknown;
			try {
				result = fn.apply(s, args);
			} catch (err) {
				// The store queued nothing: the attempt retires, and every entry stays on its path.
				if (attempt) void peer.spool.answer(attempt, Promise.resolve("refused"), s);
				throw err;
			}
			if (attempt) void peer.spool.answer(attempt, queuedAnswer(s, path), s);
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

/**
 * The thread's record of one transcript path, which every client shares: the transcript generation new spooled work
 * on the path belongs to, the drops of the path in flight, the generation a failed drop may have ended when no read
 * proved its outcome, and the takeovers holding the path. A drop that removed the transcript ends its generation
 * ({@link confirmDrop}): each client's spool of the path in that generation is cleared and closed, and work on the
 * path after it belongs to the next one. The record is kept until nothing of an older generation can still arrive or
 * publish ({@link reclaim}); no count bounds it.
 */
interface PathRecord {
	/** The generation new spooled work on the path belongs to; a confirmed drop starts the next. */
	generation: number;
	/** Drops of the path in flight: each settles once the store answered it and the thread read its outcome. */
	readonly drops: Set<Promise<void>>;
	/**
	 * The generation a failed drop may have ended, when no read proved its outcome: no takeover writes an entry of that
	 * generation until a read shows whose transcript the path holds. A transcript there proves nothing by being there
	 * (another client may have made a new one since the drop): only its header's session does ({@link adopt}).
	 */
	unread: number | undefined;
	/** Settles once every takeover holding the path ended (see {@link reserve}); a call that names the path waits for it. */
	held: Promise<void> | undefined;
	/** How many takeovers hold the path. */
	holders: number;
	/**
	 * The synchronous whole-body writes of the path this thread ran while a takeover held it (the store queued each
	 * publish): a takeover refuses its own write past one of them and reads the path again.
	 */
	admitted: number;
}

const records = new Map<string, PathRecord>();

function recordFor(path: string): PathRecord {
	let record = records.get(path);
	if (!record) {
		record = { generation: 0, drops: new Set(), unread: undefined, held: undefined, holders: 0, admitted: 0 };
		records.set(path, record);
	}
	return record;
}

/** The transcript generation new spooled work on `path` belongs to. */
function generationOf(path: string): number {
	return records.get(path)?.generation ?? 0;
}

/** The spools of closed clients whose takeover still runs: a drop closes their copy of the path too. */
const closingSpools = new Set<ClientSpool>();

/** Every spool a drop closes: each live client's, and each closed client's until its takeover ends. */
function* allSpools(): Iterable<ClientSpool> {
	for (const peer of peers.values()) yield peer.spool;
	yield* closingSpools;
}

/**
 * Forget `path`'s record once it keeps nothing: no drop in flight or unread, no takeover holding it, and no spool (a
 * live client's, or one a takeover is adopting) that keeps the path or has an unresolved attempt touching it. An entry
 * an older generation could still send is refused by the spool that kept the path when the generation ended (each
 * keeps its closed copy while its client lives, so the record lives as long), and a body of it that could still
 * publish is such an attempt.
 */
function reclaim(path: string): void {
	const record = records.get(path);
	if (!record || record.drops.size > 0 || record.unread !== undefined || record.holders > 0) return;
	for (const spool of allSpools()) if (spool.holds(path) || spool.names(path)) return;
	records.delete(path);
}

/** A drop removed `path`'s transcript and ended its generation `generation`: close every spool's copy of it. */
function confirmDrop(path: string, generation: number): void {
	const record = recordFor(path);
	if (record.unread !== undefined && record.unread <= generation) record.unread = undefined;
	if (record.generation > generation) return;
	record.generation = generation + 1;
	for (const spool of allSpools()) spool.invalidate(path, generation);
}

/**
 * Run `drop`, an unlink or a delete of `path`'s session. The drop ends the path's generation, and every entry and
 * attempt of it with it (a takeover that wrote them after it would bring the session back), but only once the
 * transcript is gone: a drop the store refused keeps what the clients' spools accepted, and a delete that removed the
 * transcript and then failed (on its artifacts) ends it. A failure after which a read finds no file ends it too. Any
 * other failure decides neither way, a transcript found at the path included: the generation stays fenced
 * ({@link PathRecord.unread}), and a takeover of it reads whose transcript the path holds first. While the drop runs, a
 * new entry of the path is not kept and a takeover of it waits for the outcome.
 */
async function dropPath(s: SessionStorage, path: string, drop: () => Promise<unknown>): Promise<unknown> {
	const record = recordFor(path);
	const generation = record.generation;
	const settled = Promise.withResolvers<void>();
	record.drops.add(settled.promise);
	try {
		const result = await drop();
		confirmDrop(path, generation);
		return result;
	} catch (error) {
		// The store confirmed the transcript gone before the artifacts failed: no read needs to decide it again.
		const outcome = error instanceof SessionArtifactsRemovalError ? "gone" : await storedTranscript(s, path);
		if (outcome === "gone") confirmDrop(path, generation);
		else {
			record.unread = generation;
			if (outcome === "unknown") {
				logger.error(
					"Session storage thread: a failed drop's outcome could not be read; no takeover writes the session until a read shows whose transcript is there",
					{ path, err: error },
				);
			}
		}
		throw error;
	} finally {
		record.drops.delete(settled.promise);
		settled.resolve();
		reclaim(path);
	}
}

/**
 * What the store holds at `path`, read again from the store: no file (`gone`), or a transcript, with the session its
 * header names; `unknown` when that read fails.
 */
async function storedTranscript(
	s: SessionStorage,
	path: string,
): Promise<"gone" | "unknown" | { readonly session: string | undefined }> {
	try {
		await s.refresh?.({ paths: [path] });
		return { session: transcriptSession(await s.readText(path)) };
	} catch (err) {
		if (isEnoent(err)) return "gone";
		logger.warn("Session storage thread: a failed drop's outcome could not be read", { path, err });
		return "unknown";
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
		closed: false,
	};
	link.exportClass<SessionStorageWriter, StorageWriterProtocol>(
		STORAGE_WRITER_KIND,
		(v): v is SessionStorageWriter => typeof v === "object" && v !== null && writers.has(v),
		{
			appendSync: (w, line) => w.appendSync?.(line),
			append: (w, line) => w.append(line),
			flush: w => {
				const flushed = w.flush();
				// A confirmed flush past the spool's size bound reads the path back and drops what it shows.
				const path = peer.writerPaths.get(w);
				const s = store;
				if (path !== undefined && s && peer.spool.spooling) {
					void flushed.then(() => peer.spool.prune(s, path)).catch(() => {});
				}
				return flushed;
			},
			flushSync: w => w.flushSync?.(),
			isOpen: w => w.isOpen(),
			removedWithDirectory: w => w.removedWithDirectory?.() ?? false,
			close: async w => {
				try {
					await w.close();
				} finally {
					peer.writers.delete(w);
					// The manager closed the writer: read the path back, and drop what the store shows.
					const path = peer.writerPaths.get(w);
					const s = store;
					if (path !== undefined && s && peer.spool.spooling) void peer.spool.prune(s, path, 0);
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
	link.handle("op", (method, args) => {
		// The store keys its `refusalPath` answer by the error object, which never reaches the client: the answer goes
		// with the error ({@link carryRefusalPath}), asked for the path of a drain call.
		const drained = method === "drain" && typeof args[0] === "string" ? args[0] : undefined;
		const carry = (error: unknown): never => {
			const s = store;
			throw s ? carryRefusalPath(s, error, drained) : error;
		};
		// A call that names a path a takeover holds (a revive of the session, a write of it) waits until the takeover
		// ended, then runs. A synchronous call names no path here: it never waits (see `writeTextSync`).
		const paths = storagePathArguments(method, args);
		const dispatched = (): unknown => {
			const result = dispatch(peer, method, args);
			if (paths && PATH_WRITES.has(method) && result instanceof Promise) trackPathWork(paths, result);
			return result;
		};
		const run = (): unknown =>
			paths?.some(path => records.get(path)?.held !== undefined) ? whenUnheld(paths, dispatched) : dispatched();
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
			// so the exit's outcome reports it. A drain that never ran (its client closed while it waited) took none.
			if (peer.closed && !(error instanceof RpcClosedError)) noteUnreportedRefusal(error, drained);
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
		const record = records.get(path);
		// An entry a manager made while its session was being dropped belongs to no stored session; nor does one of a
		// generation a drop ended (the client's spool of the path is closed): the client hears that the thread did not
		// keep it.
		if (record && record.drops.size > 0) return false;
		return peer.spool.accept(path, entries, prefix, materialize, record?.generation ?? 0);
	});
	// A worker's client says it spools before anything else it sends: a drop that ends a path's generation closes its
	// spool of the path too, spooled or not, since its manager may hold that session.
	link.onNotify("spoolClient", () => peer.spool.announce());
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
		// delete in its bound, in this release or an earlier one: a closed client's claim, a release the drain waited
		// for) or fails reads as not released; one that answers nothing reads as released.
		const released = s.releaseHeldClaims
			? await withinValue(s.releaseHeldClaims(), left()).then(
					answer => answer !== TIMED_OUT_OR_FAILED && answer !== false,
				)
			: true;
		// A write still on the wire when the drain settled (a closed client's) can be refused while the claims are
		// released: a second drain takes that refusal too, so the outcome never reads clean over it.
		const settled = await within(drainTaking(), left());
		// A closed client's drain still waiting can take a refusal no reply carries: wait for those drains within the
		// bound, then report what each took. One still waiting at the bound may yet take one, so it reads as not drained.
		const clientsDrained = await within(Promise.all(clientDrains), left());
		const unreported = unreportedRefusals.splice(0);
		refused.push(...unreported);
		// Read now, with the outcomes: a path still adopting when the takeovers were waited for may have been written
		// during the drain, and counting the snapshot before it would report it both held and confirmed.
		const heldPaths = [...records].filter(([, record]) => record.holders > 0).map(([path]) => path);
		const spool = { ...adoptionOutcomes, held: adoptionOutcomes.held + heldPaths.length, heldPaths };
		const clean = drained && settled && clientsDrained && adopted && unreported.length === 0;
		return { drained: clean, released, spool, refused };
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

/** The asynchronous calls that write a path they name (a drop has its own record: {@link dropPath}). */
const PATH_WRITES: ReadonlySet<string> = new Set([
	"writeText",
	"writeTextAtomic",
	"writeLinesAtomic",
	"rename",
	"renameNoReplace",
	"updateSessionTitle",
]);
/** Every client's asynchronous writes in flight, by the paths they name: a takeover of a path reads after them. */
const pathWork = new Map<string, Set<Promise<unknown>>>();

/** Keep `work`, an asynchronous write that names `paths`, in {@link pathWork} until it settles. */
function trackPathWork(paths: readonly string[], work: Promise<unknown>): void {
	const settled = work.then(
		() => {},
		() => {},
	);
	for (const path of paths) {
		let inFlight = pathWork.get(path);
		if (!inFlight) {
			inFlight = new Set();
			pathWork.set(path, inFlight);
		}
		inFlight.add(settled);
	}
	void settled.then(() => {
		for (const path of paths) {
			const inFlight = pathWork.get(path);
			inFlight?.delete(settled);
			if (inFlight?.size === 0) pathWork.delete(path);
		}
	});
}

/** Run `run` once no takeover holds any of `paths`, in the same step as the check (see {@link reserve}). */
async function whenUnheld(paths: readonly string[], run: () => unknown): Promise<unknown> {
	for (;;) {
		const held = paths.map(path => records.get(path)?.held).filter(hold => hold !== undefined);
		if (held.length === 0) return run();
		await Promise.all(held);
	}
}

/** A takeover's hold of one path, taken before `closePeer` yields. */
interface Reservation {
	readonly path: string;
	readonly record: PathRecord;
	/** The takeovers that held the path before this one: this one waits for them. */
	readonly prior: Promise<void> | undefined;
	release(): void;
}

/** Hold `path` for a takeover: from now, a call that names it waits until every holder released it. */
function reserve(path: string): Reservation {
	const record = recordFor(path);
	const prior = record.held;
	const done = Promise.withResolvers<void>();
	record.held = prior ? Promise.all([prior, done.promise]).then(() => {}) : done.promise;
	record.holders++;
	let released = false;
	return {
		path,
		record,
		prior,
		release() {
			if (released) return;
			released = true;
			record.holders--;
			done.resolve();
			if (record.holders === 0) record.held = undefined;
			reclaim(path);
		},
	};
}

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

/** `true` once `work` settles; `false` when the exit's bound for the takeovers passes first (at once after it). */
function settlesBeforeExitBound(work: Promise<unknown>): Promise<boolean> {
	return Promise.race([
		work.then(
			() => true,
			() => true,
		),
		wakeAdoptions.promise.then(() => false),
	]);
}

/**
 * Write a dead client's spooled entries on the path `reservation` holds (see `ClientSpool.settle`), once nothing they
 * depend on can still change: the takeovers that held the path before, the client's attempts that touch the path
 * (each settled by its own answer), the writes other clients sent for the path before it was held, and the path's
 * drops. While the store refuses, try again on a timer with backoff, until it accepts or the exit coordinator's bound
 * passes. `counted`: the client had entries on the path when it closed. A path held only because an attempt touches
 * it answers `undefined` (no outcome), unless the exit's bound leaves it unresolved (`held`).
 */
async function adopt(
	client: string,
	spool: ClientSpool,
	reservation: Reservation,
	counted: boolean,
): Promise<SpoolOutcome | undefined> {
	const { path, record } = reservation;
	// Each wait is bounded as a refusal is: at the exit's bound the path is reported held.
	const waited = async (work: Promise<unknown> | undefined, what: string): Promise<boolean> => {
		if (!work || (await settlesBeforeExitBound(work))) return true;
		logger.error(`Session storage thread: ${what} was unanswered until exit; its spooled entries were not written`, {
			client,
			path,
			entries: spool.pendingCount(path),
		});
		return false;
	};
	if (!(await waited(reservation.prior, "an earlier takeover of a dead client's session"))) return "held";
	const attempts = spool.attemptsTouching(path);
	const answered = attempts.length > 0 ? Promise.all(attempts.map(attempt => attempt.answered)) : undefined;
	if (!(await waited(answered, "a dead client's whole-body write"))) return "held";
	const work = pathWork.get(path);
	if (!(await waited(work?.size ? Promise.all(work) : undefined, "a write another client sent for the path"))) {
		return "held";
	}
	let delayMs = ADOPT_RETRY_FIRST_MS;
	for (let attempt = 1; ; attempt++) {
		// A drop of the path in flight decides first: it ends these entries' generation only if it removed the transcript.
		if (record.drops.size > 0) await Promise.all(record.drops);
		const entries = spool.pendingCount(path);
		// A drop ended the generation of the client's spool of the path: writing it would make the store hold it again.
		if (spool.isDropped(path)) {
			logger.info(
				"Session storage thread: a dead client's session was dropped; its spooled entries were not written",
				{ client, path, entries },
			);
			return counted ? "dropped" : undefined;
		}
		try {
			const s = store;
			if (!s) throw new Error("session storage thread: the store is not open");
			// An attempt the store answered whose read of its destination failed: read it now, and write nothing while
			// the read fails (retried as a refusal is).
			for (const unread of spool.attemptsTouching(path)) await spool.reconcile(unread, s);
			// A failed drop left its outcome unread for this spool's generation: read it now, and write nothing while it
			// stays unknown (retried as a refusal is, until the exit's bound, which reports the entries held).
			const generation = spool.generationOf(path);
			if (record.unread !== undefined && generation !== undefined && generation <= record.unread) {
				const stored = await storedTranscript(s, path);
				if (stored === "unknown") {
					throw new Error(`session storage thread: whether a failed drop removed ${path} is not known`);
				}
				// Only a transcript of the session these entries belong to is the one the drop left: no file, or another
				// session's transcript (made since), means the drop removed it.
				const own = stored === "gone" ? false : spool.ownsSession(path, stored.session);
				if (own === undefined) {
					throw new Error(
						`session storage thread: whose transcript ${path} holds after a failed drop is not known`,
					);
				}
				if (!own) {
					confirmDrop(path, record.unread);
					continue;
				}
				record.unread = undefined;
			}
			if (!counted && spool.pendingCount(path) === 0) return undefined;
			// A synchronous write of the path this thread ran since now makes the store refuse this adoption's write
			// at its publish, and the adoption reads the path again.
			const admitted = record.admitted;
			const outcome = await spool.settle(s, path, () => record.admitted === admitted);
			if (outcome === "diverged") {
				logger.error(
					"Session storage thread: a dead client's spooled entries do not follow the stored session, or another session's transcript is there; nothing was written",
					{ client, path, entries },
				);
			} else if (outcome === "dropped") {
				logger.error(
					"Session storage thread: a dead client's session is gone from the store (dropped, or removed after a read showed it); its spooled entries were not written",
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
			// would hold the path open, and with it every call of every client that names it.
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
 * The client is gone: admit nothing more from it, then give back everything it took. Before anything awaits, its
 * claims and path holds pass to a takeover, and the takeover holds every path it depends on: each path the client
 * spooled entries on, and the destination and source paths of each whole-body write of its still unresolved. A call
 * of any client that names a held path waits until the takeover ended (a synchronous body write runs, and makes the
 * takeover read the path again). The takeover ends its iterators, closes its writers (their accepted appends are in
 * the store's queue and land), writes its spooled entries after what the store holds (see {@link adopt}), and only
 * then gives the paths, holds and claims back.
 */
function closePeer(client: string): Promise<void> {
	const peer = peers.get(client);
	if (!peer) return Promise.resolve();
	peer.closed = true;
	peers.delete(client);
	peer.link.close(`client ${client} closed`);
	// What it set in the shared coordination ends with it (an append or a copy it ran will not finish).
	for (const [slot, entry] of coordination) if (entry.client === client) clearCoordination(slot);
	const spool = peer.spool;
	closingSpools.add(spool);
	const pending = new Set(spool.pendingPaths());
	const affected = new Set(pending);
	for (const attempt of spool.unresolved()) for (const path of attempt.paths) affected.add(path);
	const reservations = [...affected].map(reserve);
	const claims = [...peer.claims];
	const holds = [...peer.holds];
	peer.claims.clear();
	peer.holds.clear();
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
			reservations.map(async reservation => {
				let result: SpoolOutcome | undefined = "held";
				try {
					result = await adopt(client, spool, reservation, pending.has(reservation.path));
				} catch (err) {
					// The adoption itself failed (not the store refusing, which `adopt` retries): end it anyway. A path
					// left held holds every later call of every client that names it.
					logger.error("Session storage thread: a dead client's adoption failed; its entries were not written", {
						client,
						path: reservation.path,
						err,
					});
				} finally {
					if (result) adoptionOutcomes[result]++;
					spool.forget(reservation.path);
					reservation.release();
				}
			}),
		);
		for (const [path, count] of holds) {
			for (let i = 0; i < count; i++) store?.releasePath?.(path);
		}
		for (const release of claims) releaseQuietly(client, release);
	})()
		.catch(err => logger.error("Session storage thread: a closed client's takeover failed", { client, err }))
		.finally(() => {
			// The closed client's spool refuses nothing more: a path record its closed copies kept alive goes too.
			closingSpools.delete(spool);
			for (const path of new Set([...affected, ...spool.keptPaths()])) reclaim(path);
		});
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
