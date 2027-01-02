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
 * Per key it keeps a record every client shares (`PathRecord`): the transcript installed there and the ones reserved
 * there, the body attempts, drops and moves of the key in flight, and the takeovers holding it. A failed drop reads
 * what it left until a read decides or its deadline passes; no record outlives what it is for.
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
import { RpcClosedError, type RpcFrame, RpcLink, rpcSync } from "../thread/rpc";
import type { SessionBlobTier } from "./blob-store";
import { sessionOpenFailure } from "./session-open-failure";
import {
	SessionArtifactsRemovalError,
	type SessionCoordinationValue,
	SessionDropUnresolvedError,
	type SessionStorage,
	type SessionStorageWriter,
	SessionLeaseLostError,
	SessionWriteConflictError,
	SessionWriteRefusalsError,
	StaleWriterError,
	type TranscriptDirectorySnapshot,
} from "./session-storage";
import { isPostgresUrl, PostgresStoreClient } from "./sql-postgres-client";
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
import {
	type BindingTable,
	type BodyAnswer,
	type BodyAttempt,
	bodySession,
	ClientSpool,
	readBack,
	type Retirement,
	type SpoolOutcome,
	Transcript,
	type TranscriptSpool,
	transcriptSession,
} from "./storage-thread-spool";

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
	 * Its managers' writer handles, the entries they made that no read-back of this thread has shown yet, and its
	 * whole-body writes still unresolved (`./storage-thread-spool`).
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

/** The options whose values a client sends as callbacks, which the store calls back (`./remote-session-storage`). */
const CALLBACK_OPTIONS = ["onPublished", "onLost", "onWait", "onLockedOut"] as const;

/**
 * `options` with each callback of the client (a write's `onPublished`, a claim's `onLost`, `onWait` and
 * `onLockedOut`) in a wrapper that never throws at the store. The store calls one when its event happens, which can
 * be after the client closed: the call then rejects (`RpcClosedError`), and a rejection the store never awaits would
 * end this thread. A delivery that fails is logged; the store gets a settled promise.
 */
function guardedCallbacks<T extends Record<string, unknown> | undefined>(peer: Peer, method: string, options: T): T {
	if (!options || !CALLBACK_OPTIONS.some(name => typeof options[name] === "function")) return options;
	const guarded: Record<string, unknown> = { ...options };
	for (const name of CALLBACK_OPTIONS) {
		const callback = options[name];
		if (typeof callback !== "function") continue;
		const undelivered = (delivery: unknown): undefined => {
			logger.warn("Session storage thread: a callback of the store could not reach its client", {
				client: peer.client,
				method,
				callback: name,
				err: delivery,
			});
			return undefined;
		};
		guarded[name] = (...args: unknown[]): unknown => {
			try {
				return Promise.resolve(Reflect.apply(callback, undefined, args)).catch(undelivered);
			} catch (delivery) {
				return undelivered(delivery);
			}
		};
	}
	return guarded as T;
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
				(Record<string, unknown> & { guard?: StorageGuardWord; writerHandle?: string }) | undefined,
			];
			const { guard, writerHandle, ...given } = options ?? {};
			const rest = guardedCallbacks(peer, method, given);
			const intent = writeIntent(peer, path, writerHandle, body);
			const fence =
				typeof rest.expectedSize === "number" || rest.expectedSize === null ? rest.expectedSize : undefined;
			overtake(path, intent.owner);
			// Each whole body is an attempt of its own, which its own answer settles (`./storage-thread-spool`).
			const attempt = peer.spool.stage(
				path,
				intent.owner,
				intent.transcript,
				intent.creates,
				fence,
				guard !== undefined,
			);
			// The guard's last answer to the store: one it read false publishes nothing (the target stays untouched).
			let guardRefused = false;
			const commitGuard = (): boolean => {
				const open = guard !== undefined && Atomics.load(guard.word, 0) === 1;
				guardRefused = !open;
				return open;
			};
			const written = (
				guard ? fn.call(s, path, body, { ...rest, commitGuard }) : fn.call(s, path, body, options && rest)
			) as Promise<void>;
			// The caller's guard stopped the publish (the caller cancelled this body), or the store refused it because
			// the content it stated is not the stored one: the write changed nothing. Any other answer is read back.
			const answer = written.then(
				(): BodyAnswer => (guardRefused ? "refused" : "answered"),
				(err: unknown): BodyAnswer => (err instanceof SessionWriteConflictError ? "refused" : "answered"),
			);
			if (attempt) void peer.spool.answer(attempt, answer, s);
			if (intent.transcript) return written;
			// A body no transcript owns settles what it replaced before its caller hears the answer.
			return answer.then(answered => {
				if (answered === "answered") foreignWrite(path, bodySession(body), fence === null);
				return written;
			});
		}
		case "writeTextSync":
		case "writeLinesSync": {
			const [path, body, options] = args as [
				string,
				unknown,
				(Record<string, unknown> & { expectedSize?: number | null; writerHandle?: string }) | undefined,
			];
			const { writerHandle, ...given } = options ?? {};
			const rest = guardedCallbacks(peer, method, given);
			const intent = writeIntent(peer, path, writerHandle, body);
			// A takeover holding the path refuses its own write past this one, whose publish the store queues now,
			// and reads the path again (see `closePeer`): this thread never waits inside a synchronous call.
			const record = records.get(path);
			if (record?.held) record.admitted++;
			overtake(path, intent.owner);
			const attempt = peer.spool.stage(
				path,
				intent.owner,
				intent.transcript,
				intent.creates,
				rest.expectedSize,
				false,
			);
			let result: unknown;
			try {
				result = fn.call(s, path, body, options && rest);
			} catch (err) {
				// The store queued nothing: the attempt retires, and every entry stays spooled.
				if (attempt) void peer.spool.answer(attempt, Promise.resolve("refused"), s);
				throw err;
			}
			const answer = queuedAnswer(s, path);
			if (attempt) void peer.spool.answer(attempt, answer, s);
			if (!intent.transcript) {
				const vacancy = rest.expectedSize === null;
				void answer.then(() => foreignWrite(path, bodySession(body), vacancy));
			}
			return result;
		}
		case "writeText": {
			const [path, body] = args as [string, string];
			const written = fn.apply(s, args) as Promise<void>;
			// A whole write no transcript owns (it names no writer): what it replaced is settled before the answer.
			return written.then(
				() => foreignWrite(path, bodySession(body), false),
				(err: unknown) => {
					foreignWrite(path, bodySession(body), false);
					throw err;
				},
			);
		}
		case "deleteSessionWithArtifacts":
		case "unlink":
			return dropPath(peer, s, String(args[0]), method === "deleteSessionWithArtifacts", async () =>
				fn.apply(s, args),
			);
		case "rename":
		case "renameNoReplace": {
			const [from, to] = args as [string, string];
			if (!records.has(from) && !records.has(to)) return fn.apply(s, args);
			return movePath(peer, s, from, to, async () => fn.apply(s, args));
		}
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
			const [sessionId, sessionPath, options] = args as [unknown, unknown, Record<string, unknown> | undefined];
			const guarded = guardedCallbacks(peer, method, options);
			const release = fn.call(s, sessionId, sessionPath, guarded) as (() => void) | null;
			return release === null ? null : trackClaim(peer, release);
		}
		case "acquireSessionClaim": {
			const [sessionId, sessionPath, options] = args as [unknown, unknown, Record<string, unknown> | undefined];
			const guarded = guardedCallbacks(peer, method, options);
			const claimed = fn.call(s, sessionId, sessionPath, guarded) as Promise<(() => void) | null>;
			return claimed.then(release => (release === null ? null : trackClaim(peer, release)));
		}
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
/**
 * Drains and drops of the clients in flight, each settled once its answer was read (see {@link unreportedRefusals}):
 * a drop's outcome can stay unknown past its client's close ({@link noteUnresolvedDrop}).
 */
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

/** Keep a closed client's drop whose outcome stayed unknown for the exit's outcome: no reply carries it. */
function noteUnresolvedDrop(error: SessionDropUnresolvedError): void {
	unreportedRefusals.push({ path: error.path, message: error.message });
	logger.warn("Session storage thread: a closed client's drop ended with its outcome unknown; the exit reports it", {
		path: error.path,
	});
}

/** The production deadline of a failed drop's outcome reads ({@link dropDeadlineMs}). */
const DROP_DEADLINE_MS = 30_000;
/**
 * How long a failed drop keeps reading what it left before it reports the outcome unknown
 * (`SessionDropUnresolvedError`): the `session-storage-init` message's `dropDeadlineMs`, capped by the exit's bound
 * once the exit began.
 */
let dropDeadlineMs = DROP_DEADLINE_MS;
const DROP_READ_FIRST_MS = 20;
const DROP_READ_MAX_MS = 2_000;

/**
 * A drop (an unlink or a delete) or a move while it runs. A later write, drop or move of one of its keys overtakes it,
 * and a takeover of a transcript at one of them waits for it.
 */
interface StructuralOp {
	/** The keys it names: the dropped key, or a move's source and destination. */
	readonly keys: readonly string[];
	/** The keys a write, drop or move began at after it: a read of one of them shows theirs too. */
	readonly overtaken: Set<string>;
	/** Settles once it ended: answered, and its outcome applied. */
	readonly done: Promise<void>;
	/**
	 * A move's: the transcript it found at its source, set as it goes to the store. Until the move ends, a body that
	 * lands at the source leaves that transcript to the move ({@link foreignWrite}).
	 */
	moving?: Transcript;
}

/**
 * The thread's record of one key, which every client shares: the transcript installed there and the ones reserved
 * there (`./storage-thread-spool`, `Transcript`), the body attempts, drops and moves of the key in flight, and the
 * takeovers holding it. It lives while one of them needs it ({@link reclaim}); nothing else keeps it.
 */
interface PathRecord {
	/** The transcript installed at the key. */
	transcript: Transcript | undefined;
	/** The transcripts reserved at the key by a lazy create, until one is installed or nothing names them. */
	readonly pending: Set<Transcript>;
	/** The body attempts to the key not yet resolved, of every client that spools. */
	readonly attempts: Set<BodyAttempt>;
	/** The drops of the key in flight. */
	readonly drops: Set<StructuralOp>;
	/** The moves from or to the key in flight. */
	readonly moves: Set<StructuralOp>;
	/** Settles once every takeover holding the key ended (see {@link reserve}); a call that names the key waits for it. */
	held: Promise<void> | undefined;
	/** How many takeovers hold the key. */
	holders: number;
	/**
	 * The synchronous whole-body writes of the key this thread ran while a takeover held it (the store queued each
	 * publish): a takeover whose read one of them followed writes nothing (its create's guard refuses the publish) and
	 * reads the key again.
	 */
	admitted: number;
}

const records = new Map<string, PathRecord>();

function recordFor(key: string): PathRecord {
	let record = records.get(key);
	if (!record) {
		record = {
			transcript: undefined,
			pending: new Set(),
			attempts: new Set(),
			drops: new Set(),
			moves: new Set(),
			held: undefined,
			holders: 0,
			admitted: 0,
		};
		records.set(key, record);
	}
	return record;
}

/**
 * Forget `key`'s record once nothing needs it: no attempt, drop, move or takeover of the key, and no writer, spool or
 * attempt that names a transcript installed or reserved there. A later writer of the key gets a transcript of its own.
 */
function reclaim(key: string): void {
	const record = records.get(key);
	if (!record || record.attempts.size > 0 || record.drops.size > 0 || record.moves.size > 0 || record.holders > 0) {
		return;
	}
	if (record.transcript?.referenced) return;
	for (const reserved of record.pending) if (reserved.referenced) return;
	records.delete(key);
}

/**
 * End `transcript` as `how` says: its key forgets it, and no writer of it keeps anything more. A drop removed it:
 * each client's spool of it is cleared, and its takeover writes nothing and reports nothing. Another transcript
 * replaced it, or no read showed what an operation did to it: its spools keep their entries, which a takeover
 * reports (`diverged`, `held`) and never writes.
 */
function retire(transcript: Transcript, how: Retirement): void {
	if (transcript.state === "retired") return;
	const record = records.get(transcript.key);
	if (record?.transcript === transcript) record.transcript = undefined;
	record?.pending.delete(transcript);
	transcript.state = "retired";
	transcript.retirement = how;
	transcript.grant = false;
	if (how === "dropped") {
		for (const spool of transcript.spools) {
			spool.clear();
			spool.owner.forgetIfIdle(spool);
		}
	}
	reclaim(transcript.key);
}

/** The transcripts a session delete the store confirmed removed ({@link announceDeleted}). */
const deletedTranscripts = new WeakSet<Transcript>();

/**
 * A session delete (`deleteSessionWithArtifacts`) the store confirmed removed `removed`, the key and the keys of the
 * thread's records under its directory, and ended `transcripts`: each client whose managers hold no writer handle
 * hears of it before the delete answers (`sessionDeleted`; the client's `onSessionDeleted`). A client with handles
 * hears of it at the first entry one of its managers hands to one of `transcripts` (`spoolAccept` answers
 * `"deleted"`). A plain unlink is not a session delete: no client hears of it, and its managers write the file again.
 */
function announceDeleted(removed: readonly string[], transcripts: readonly (Transcript | undefined)[]): void {
	for (const transcript of transcripts) if (transcript) deletedTranscripts.add(transcript);
	for (const other of peers.values()) {
		if (!other.closed && !other.spool.spooling) other.link.notify("sessionDeleted", removed);
	}
}

/** Install `transcript` at its key: another transcript there is replaced, and every reservation there ends. */
function install(transcript: Transcript): void {
	const record = recordFor(transcript.key);
	record.pending.delete(transcript);
	if (record.transcript && record.transcript !== transcript) retire(record.transcript, "replaced");
	for (const reserved of record.pending) reserved.grant = false;
	record.transcript = transcript;
	transcript.state = "bound";
	transcript.grant = false;
	transcript.keys.add(transcript.key);
	transcript.revision++;
}

/** What the spools keep of the keys (`./storage-thread-spool`, `BindingTable`). */
const bindings: BindingTable = {
	installedAt: key => records.get(key)?.transcript,
	install,
	released(transcript) {
		if (transcript.referenced) return;
		if (transcript.state === "pending") records.get(transcript.key)?.pending.delete(transcript);
		reclaim(transcript.key);
	},
	attemptStarted(attempt) {
		records.get(attempt.destination)?.attempts.add(attempt);
	},
	attemptEnded(attempt) {
		if (records.get(attempt.destination)?.attempts.delete(attempt)) reclaim(attempt.destination);
	},
};

/**
 * A write of `owner` begins at `key` (or, with no owner, a drop or a move, `op`): every other operation of the key in
 * flight is overtaken, so a read of the key no longer shows what it did alone.
 */
function overtake(key: string, owner: string | undefined, op?: StructuralOp): void {
	const record = records.get(key);
	if (!record) return;
	for (const attempt of record.attempts) if (owner === undefined || attempt.owner !== owner) attempt.overtaken = true;
	for (const other of record.drops) if (other !== op) other.overtaken.add(key);
	for (const other of record.moves) if (other !== op) other.overtaken.add(key);
}

/**
 * A whole body no transcript owns landed at `key`, or failed in a way only a read can decide, naming `session` in its
 * header; `vacancy`: it was fenced on no file. It replaces the transcript installed there, unless it is that
 * transcript's session rewriting it (not fenced on no file, with no drop of the key running), and it ends every
 * reservation there. A transcript that a move from `key` is taking to its destination is not replaced: the store may
 * have moved it already, and the body is then another transcript's. It leaves the key, and the move's answer decides
 * where it is (`movePath`): at the destination with its spool once the store answered, else proved or uncertain.
 */
function foreignWrite(key: string, session: string | undefined, vacancy: boolean): void {
	const record = records.get(key);
	if (!record) return;
	const installed = record.transcript;
	const transit = installed && [...record.moves].find(op => op.moving === installed && op.keys[0] === key);
	if (transit) {
		// Its move's reads of the key now show this body too.
		transit.overtaken.add(key);
		record.transcript = undefined;
	} else if (installed && (session !== installed.session || vacancy || record.drops.size > 0)) {
		retire(installed, "replaced");
	}
	for (const reserved of record.pending) reserved.grant = false;
}

/** Whose a whole body is: the transcript its writer handle rewrites or creates, or none (a foreign write). */
interface WriteIntent {
	/** The writer handle it named, or the client: a write of another owner overtakes its attempt. */
	readonly owner: string;
	readonly transcript: Transcript | undefined;
	readonly creates: boolean;
}

/**
 * See {@link WriteIntent}: the body is its writer's transcript's when it goes to the transcript's key and names its
 * session, and the transcript is installed there (a rewrite) or reserved there with a reservation that holds (its
 * create). Throws `StaleWriterError`, before anything reaches the store, for a handle the client does not hold, and
 * for one bound to a placement of its transcript that ended (`SpoolWriter.current`: moves of another client took the
 * transcript away and brought it back), whose manager never saw the moves.
 */
function writeIntent(peer: Peer, path: string, handle: unknown, body: unknown): WriteIntent {
	if (typeof handle !== "string") return { owner: peer.client, transcript: undefined, creates: false };
	const writer = peer.spool.writer(handle);
	if (!writer || !writer.current) throw new StaleWriterError(path, handle);
	const transcript = writer.transcript;
	if (transcript && transcript.key === path && bodySession(body) === transcript.session) {
		if (transcript.state === "bound") return { owner: handle, transcript, creates: false };
		if (transcript.state === "pending" && transcript.grant) return { owner: handle, transcript, creates: true };
	}
	return { owner: handle, transcript: undefined, creates: false };
}

/** The ends of the drops and moves of `keys` in flight: a later one runs after them. */
function structuralWork(keys: readonly PathRecord[]): Promise<unknown> {
	const done = keys.flatMap(record => [...record.drops, ...record.moves].map(op => op.done));
	return done.length > 0 ? Promise.all(done) : Promise.resolve();
}

/** Writer handles issued, for their ids. */
let writersIssued = 0;

/** Bytes of a key's head a verified open reads for the header, where the store reads a range. */
const HEAD_BYTES = 64 * 1024;

/**
 * What the store's index shows at `key` now, for a verified open: whether a file is there (`undefined`: it cannot
 * tell without a read), and the session its header names when the store reads a range synchronously.
 */
function storedHead(s: SessionStorage, key: string): { present: boolean | undefined; session: string | undefined } {
	try {
		if (!s.existsSync(key)) return { present: false, session: undefined };
	} catch {
		return { present: undefined, session: undefined };
	}
	try {
		const head = s.readTextRangeSync?.(key, 0, HEAD_BYTES);
		return { present: true, session: head === undefined ? undefined : transcriptSession(head) };
	} catch {
		return { present: true, session: undefined };
	}
}

/**
 * The transcript a new writer of `session` at `key` writes (`SessionStorage.attachWriter`). A lazy create reserves a
 * new one at the key, whose reservation holds while no transcript is installed there. A verified open binds to the
 * transcript installed at the key when it is of `session`; at a key with none, to what the store's index shows
 * there: a reservation of `session` whose file is there now, else a new transcript. `undefined` (a handle that keeps
 * nothing) when the key holds another session's transcript or no file, or when a reservation of another session
 * holds there and none of `session` does: the file is then most likely that reservation's create, which no read has
 * shown yet. A store that reads no header synchronously binds on the file being there.
 */
function attachTarget(s: SessionStorage, key: string, session: string, create: boolean): Transcript | undefined {
	if (create) {
		const record = recordFor(key);
		const reserved = new Transcript(session, key, "pending");
		reserved.grant = record.transcript === undefined;
		record.pending.add(reserved);
		return reserved;
	}
	const installed = records.get(key)?.transcript;
	if (installed) return installed.session === session ? installed : undefined;
	const head = storedHead(s, key);
	if (head.present === false || (head.session !== undefined && head.session !== session)) return undefined;
	const holding = [...(records.get(key)?.pending ?? [])].filter(reserved => reserved.grant);
	let found: Transcript | undefined;
	if (head.present) for (const reserved of holding) if (reserved.session === session) found = reserved;
	if (!found && holding.length > 0) return undefined;
	found ??= new Transcript(session, key, "pending");
	install(found);
	return found;
}

/**
 * Wait for `work` until `deadline()` passes: its value or its error, or `undefined` at the deadline. The deadline is
 * read again when the exit begins, which can bring it closer.
 */
async function beforeDeadline<T>(
	work: Promise<T>,
	deadline: () => number,
): Promise<{ value: T } | { error: unknown } | undefined> {
	const settled = work.then(
		(value): { value: T } => ({ value }),
		(error: unknown): { error: unknown } => ({ error }),
	);
	for (;;) {
		const waitMs = deadline() - performance.now();
		if (waitMs <= 0) return undefined;
		const { promise: woken, resolve } = Promise.withResolvers<undefined | "exit">();
		const timer = setTimeout(() => resolve(undefined), waitMs);
		const forget = adoptionDeadline === undefined ? exitStarted.on(() => resolve("exit")) : undefined;
		try {
			const result = await Promise.race([settled, woken]);
			if (result !== "exit") return result;
		} finally {
			clearTimeout(timer);
			forget?.();
		}
	}
}

/**
 * Run `drop`, an unlink of `key` or, `root`, a delete of its session, which takes the keys under the session's
 * directory with it (the store's raw prefix, the key without `.jsonl`). It runs after the drops and moves of the key
 * that began before it, and overtakes every operation of the key. While it runs, the key's writers keep nothing.
 *
 * It settles exactly the transcripts it found at the key when it began, installed or reserved by a lazy create (and,
 * for a root delete, those under the session's directory): a drop the store confirmed retires them as dropped, and so
 * does a delete that removed the transcript and then failed on the artifacts. Any other failure reads what the store
 * holds at the key until a read decides or the drop's deadline passes ({@link dropOutcome}); the store's own error is
 * the answer unless the deadline passed first (`SessionDropUnresolvedError`). No record of the drop is left once it
 * answered.
 */
async function dropPath(
	peer: Peer,
	s: SessionStorage,
	key: string,
	root: boolean,
	drop: () => Promise<unknown>,
): Promise<unknown> {
	const record = recordFor(key);
	const done = Promise.withResolvers<void>();
	const op: StructuralOp = { keys: [key], overtaken: new Set(), done: done.promise };
	const prior = structuralWork([record]);
	record.drops.add(op);
	try {
		await prior;
		if (peer.closed) throw RpcClosedError.forLink(peer.link.name, `client ${peer.client} closed before the call ran`);
		overtake(key, undefined, op);
		const installed = record.transcript;
		const reserved = [...record.pending];
		const descendants: Transcript[] = [];
		const removed = [key];
		if (root) {
			const stem = key.slice(0, -".jsonl".length);
			const prefix = stem.endsWith("/") ? stem : `${stem}/`;
			for (const [other, child] of records) {
				if (!other.startsWith(prefix)) continue;
				removed.push(other);
				if (child.transcript) descendants.push(child.transcript);
				descendants.push(...child.pending);
			}
		}
		const dropped = (): void => {
			if (installed) retire(installed, "dropped");
			for (const meant of [...reserved, ...descendants]) retire(meant, "dropped");
			// A session delete is told to the clients; a plain unlink is not, and its managers write the file again.
			if (root) announceDeleted(removed, [installed, ...reserved, ...descendants]);
		};
		let result: unknown;
		try {
			result = await drop();
		} catch (error) {
			// The store confirmed the transcript gone before the artifacts failed: no read needs to decide it again.
			if (error instanceof SessionArtifactsRemovalError) dropped();
			else await dropOutcome(peer, s, key, op, installed, reserved, descendants, error, root, removed);
			throw error;
		}
		dropped();
		return result;
	} finally {
		record.drops.delete(op);
		done.resolve();
		reclaim(key);
	}
}

/**
 * Read what a failed drop of `key` left, until a read decides or the drop's deadline passes: no file there retires what
 * it meant to remove as dropped; `installed` still there (its session in the header) is a refusal, and keeps
 * everything; another session's transcript there replaced `installed` and each of `reserved` of another session, and
 * the descendants a root delete meant are then unknown. A write, drop or move of the key after this drop began decides
 * nothing of it: the store's error stands, and this drop settles nothing. Returns in each of these cases, for the
 * store's error to be the answer. At the deadline every transcript it meant is retired as uncertain, and it throws
 * `SessionDropUnresolvedError`.
 */
async function dropOutcome(
	peer: Peer,
	s: SessionStorage,
	key: string,
	op: StructuralOp,
	installed: Transcript | undefined,
	reserved: readonly Transcript[],
	descendants: readonly Transcript[],
	error: unknown,
	root: boolean,
	removed: readonly string[],
): Promise<void> {
	const until = performance.now() + dropDeadlineMs;
	const deadline = (): number => Math.min(until, adoptionDeadline ?? Number.POSITIVE_INFINITY);
	let delayMs = DROP_READ_FIRST_MS;
	for (;;) {
		if (op.overtaken.size > 0) return;
		if (deadline() <= performance.now()) break;
		const read = await beforeDeadline(readBack(s, key, { refresh: true }), deadline);
		if (read === undefined) break;
		if (op.overtaken.size > 0) return;
		if ("value" in read) {
			const shown = read.value;
			if (shown.absent) {
				if (installed) retire(installed, "dropped");
				for (const meant of [...reserved, ...descendants]) retire(meant, "dropped");
				if (root) announceDeleted(removed, [installed, ...reserved, ...descendants]);
				return;
			}
			for (const meant of reserved) if (meant.session !== shown.session) retire(meant, "replaced");
			if (installed && shown.session !== installed.session) {
				retire(installed, "replaced");
				for (const child of descendants) retire(child, "uncertain");
			}
			return;
		}
		logger.warn("Session storage thread: a failed drop's outcome could not be read; reading again", {
			path: key,
			err: read.error,
		});
		// The pause ends by the deadline: no timer of this drop outlives its answer.
		const pauseMs = Math.min(delayMs, deadline() - performance.now());
		if (pauseMs <= 0 || (await beforeDeadline(Bun.sleep(pauseMs), deadline)) === undefined) break;
		delayMs = Math.min(delayMs * 2, DROP_READ_MAX_MS);
	}
	if (installed) retire(installed, "uncertain");
	for (const meant of [...reserved, ...descendants]) retire(meant, "uncertain");
	const unresolved = new SessionDropUnresolvedError(key, toError(error));
	logger.error("Session storage thread: a failed drop's outcome stayed unknown until its deadline", {
		path: key,
		err: error,
	});
	if (peer.closed) noteUnresolvedDrop(unresolved);
	throw unresolved;
}

/**
 * Run `move`, a rename of `from` to `to` where either key has a record. It runs after the drops and moves of either key
 * that began before it, and overtakes every operation of both. The transcript installed at `from` when it starts goes
 * to `to` once the store answered that it moved, before the reply (so before a takeover holding either key reads),
 * with its spool, and only while that transcript is still at `from` at the revision the move saw: a reverse move, or
 * a delayed answer of an older one, moves nothing else, and a body that lands at `from` meanwhile does not end it
 * ({@link foreignWrite}). A failed move reads both keys to prove where the transcript is; a read that proves neither
 * ends it as uncertain (a takeover reports its entries held). The handles of the client that ran the move name where
 * it left the transcript; another client's handle follows it to its new key, and is stale at its own key once the
 * transcript is back there (`SpoolWriter.current`).
 */
async function movePath(
	peer: Peer,
	s: SessionStorage,
	from: string,
	to: string,
	move: () => Promise<unknown>,
): Promise<unknown> {
	const source = recordFor(from);
	const destination = recordFor(to);
	const done = Promise.withResolvers<void>();
	const op: StructuralOp = { keys: [from, to], overtaken: new Set(), done: done.promise };
	const prior = structuralWork([source, destination]);
	source.moves.add(op);
	destination.moves.add(op);
	try {
		await prior;
		if (peer.closed) throw RpcClosedError.forLink(peer.link.name, `client ${peer.client} closed before the call ran`);
		overtake(from, undefined, op);
		overtake(to, undefined, op);
		const moving = source.transcript;
		op.moving = moving;
		const revision = moving?.revision;
		const stillThere = (): boolean =>
			moving !== undefined && moving.state === "bound" && moving.key === from && moving.revision === revision;
		let result: unknown;
		try {
			result = await move();
		} catch (error) {
			if (moving && stillThere()) {
				await proveMove(s, moving, from, to, op);
				// This client ran the move: its handles name where the move left the transcript.
				peer.spool.follow(moving);
			}
			throw error;
		}
		for (const reserved of source.pending) reserved.grant = false;
		if (moving && stillThere()) {
			transfer(moving, to);
			peer.spool.follow(moving);
		} else foreignWrite(to, undefined, false);
		return result;
	} finally {
		source.moves.delete(op);
		destination.moves.delete(op);
		done.resolve();
		reclaim(from);
		reclaim(to);
	}
}

/**
 * `transcript` moved to `to`: install it there (replacing another transcript, ending every reservation), at a new
 * placement: a handle of another client bound to it at `to` before it left is stale once it is back.
 */
function transfer(transcript: Transcript, to: string): void {
	const source = records.get(transcript.key);
	if (source?.transcript === transcript) source.transcript = undefined;
	const destination = recordFor(to);
	if (destination.transcript && destination.transcript !== transcript) retire(destination.transcript, "replaced");
	for (const reserved of destination.pending) reserved.grant = false;
	destination.transcript = transcript;
	transcript.key = to;
	transcript.keys.add(to);
	transcript.revision++;
	transcript.placement++;
}

/**
 * A move of `transcript` from `from` to `to` failed: read both keys. `from` showing its session and `to` not: it did
 * not move. `from` empty and `to` showing it: it moved. A write, drop or move that began at a key after this move
 * did leaves that key's read saying nothing of this move: `from` must be free of one for either answer, and `to` for
 * the second (a write at `to` alone, such as another session taking it, does not hide that the transcript stayed).
 * Anything else, or a failed read: no one knows where it is, and it ends as uncertain.
 */
async function proveMove(
	s: SessionStorage,
	transcript: Transcript,
	from: string,
	to: string,
	op: StructuralOp,
): Promise<void> {
	try {
		const [source, destination] = await Promise.all([
			readBack(s, from, { refresh: true }),
			readBack(s, to, { refresh: true }),
		]);
		const unchanged = transcript.state === "bound" && transcript.key === from && !op.overtaken.has(from);
		if (unchanged && !source.absent && source.session === transcript.session) {
			if (destination.absent || destination.session !== transcript.session) return;
		}
		const shownAtDestination = !op.overtaken.has(to) && !destination.absent;
		if (unchanged && source.absent && shownAtDestination && destination.session === transcript.session) {
			transfer(transcript, to);
			return;
		}
	} catch (err) {
		logger.warn("Session storage thread: a failed move's outcome could not be read", { from, to, err });
	}
	retire(transcript, "uncertain");
}

/**
 * Test seam (the rows' fault entry reads it with its `state` command): the state this thread keeps, counted, so a row
 * can show that it stays bounded. `records`: path records; `writers`: writer handles attached, of every client;
 * `transcripts`: transcripts a record, a writer, a spool or an attempt still names; `spools`: each client's spool of a
 * transcript; `attempts`: body attempts not yet resolved; `drops` and `moves` in flight; `peers`: clients the thread
 * still serves or takes over; `clientDropState`: spools kept of a transcript a drop removed.
 */
export interface StorageThreadCounts {
	readonly records: number;
	readonly writers: number;
	readonly transcripts: number;
	readonly spools: number;
	readonly attempts: number;
	readonly drops: number;
	readonly moves: number;
	readonly peers: number;
	readonly clientDropState: number;
}

/** See {@link StorageThreadCounts}. */
export function storageThreadCounts(): StorageThreadCounts {
	const transcripts = new Set<Transcript>();
	const moves = new Set<StructuralOp>();
	let drops = 0;
	for (const record of records.values()) {
		drops += record.drops.size;
		for (const op of record.moves) moves.add(op);
		if (record.transcript) transcripts.add(record.transcript);
		for (const reserved of record.pending) transcripts.add(reserved);
	}
	let writers = 0;
	let spools = 0;
	let attempts = 0;
	const clients = [...[...peers.values()].map(peer => peer.spool), ...closingSpools];
	for (const spool of clients) {
		const counted = spool.counts();
		writers += counted.writers;
		spools += counted.spools;
		attempts += counted.attempts;
		for (const transcript of counted.transcripts) transcripts.add(transcript);
	}
	let clientDropState = 0;
	for (const transcript of transcripts) {
		if (transcript.retirement === "dropped") clientDropState += transcript.spools.size;
	}
	return {
		records: records.size,
		writers,
		transcripts: transcripts.size,
		spools,
		attempts,
		drops,
		moves: moves.size,
		peers: clients.length,
		clientDropState,
	};
}

/** The spools of closed clients whose takeover still runs, for the thread's counts ({@link storageThreadCounts}). */
const closingSpools = new Set<ClientSpool>();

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
		spool: new ClientSpool(bindings),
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
		// with the error ({@link carryRefusalPath}), asked for the path of a drain call (`drain` or `drainQueued`, which
		// rejects as `drain` does).
		const drains = method === "drain" || method === "drainQueued";
		const drained = drains && typeof args[0] === "string" ? args[0] : undefined;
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
		if (!drains && method !== "unlink" && method !== "deleteSessionWithArtifacts") return result.catch(carry);
		const answered = result.catch((error: unknown) => {
			// The drain took this refusal out of the store's record: once its client closed, the reply reaches no one,
			// so the exit's outcome reports it. A drain that never ran (its client closed while it waited) took none.
			if (drains && peer.closed && !(error instanceof RpcClosedError)) {
				noteUnreportedRefusal(error, drained);
			}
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
	// A worker's manager attaches to its transcript (`SessionStorage.attachWriter`): the handle is this client's alone.
	link.handle("spoolAttach", (path, session, create) => {
		const s = store;
		if (!s) throw new Error("session storage thread: the store is not open");
		const id = `${peer.client}/${++writersIssued}`;
		peer.spool.attach(id, attachTarget(s, path, session, create));
		return id;
	});
	link.onNotify("spoolDetach", handle => peer.spool.detach(handle));
	link.handle("spoolAccept", (handle, path, entries, prefix, materialize) => {
		const writer = peer.spool.writer(handle);
		if (!writer?.transcript) return false;
		// A session delete the store confirmed removed the transcript: the client tells its managers
		// (`onSessionDeleted`), so the manager ends the session instead of writing it again through its store writer. A
		// plain unlink answers false below, and its manager attaches again.
		if (deletedTranscripts.has(writer.transcript)) return "deleted";
		// An entry a manager made while its session is being dropped belongs to no stored session: the client hears that
		// the thread did not keep it.
		const dropping = (key: string): boolean => (records.get(key)?.drops.size ?? 0) > 0;
		if (dropping(path) || dropping(writer.transcript.key)) return false;
		return peer.spool.accept(writer, path, entries, prefix, materialize);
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
		exitStarted.fire();
		const wake = setTimeout(() => wakeAdoptions.fire(), adoptionShareMs);
		const adopted = await within(Promise.all(takeovers), adoptionShareMs);
		clearTimeout(wake);
		wakeAdoptions.fire();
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
/**
 * A one-time event that wakes the waits on it. Each wait takes its callback out when it ends: a race against a
 * promise that settles only at exit would keep every racer (its closures, and the values and errors it carried) until
 * then, one set per wait.
 */
class ExitSignal {
	#fired = false;
	readonly #waiters = new Set<() => void>();

	fire(): void {
		this.#fired = true;
		const waiters = [...this.#waiters];
		this.#waiters.clear();
		for (const wake of waiters) wake();
	}

	/** Call `wake` when the signal fires (now, if it did); returns what takes it out again. */
	on(wake: () => void): () => void {
		if (this.#fired) {
			wake();
			return () => {};
		}
		this.#waiters.add(wake);
		return () => this.#waiters.delete(wake);
	}
}

/** Fired at the exit bound: a retry timer waiting then fires at once. */
const wakeAdoptions = new ExitSignal();
/** Fired when the exit coordinator begins: a failed drop's deadline is capped by the exit's bound from then. */
const exitStarted = new ExitSignal();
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
 * `true` once `work` settles; `false` when the exit's bound for the takeovers passes first (at once after it). Work
 * that already settled reads as settled after the bound too: its callback is queued before the wake, which runs one
 * microtask later (an adoption with nothing in flight, such as no drop or move of its key, still writes).
 */
function settlesBeforeExitBound(work: Promise<unknown>): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	let forget = (): void => {};
	const settled = (): void => {
		forget();
		resolve(true);
	};
	work.then(settled, settled);
	forget = wakeAdoptions.on(() => queueMicrotask(() => resolve(false)));
	return promise;
}

/**
 * The keys a dead client's spool of `transcript` depends on: the key it is installed or reserved at, and both keys of
 * each move of it in flight.
 */
function obligationKeys(transcript: Transcript): string[] {
	const keys = new Set([transcript.key]);
	for (const op of records.get(transcript.key)?.moves ?? []) for (const key of op.keys) keys.add(key);
	return [...keys];
}

/**
 * Write a dead client's spooled entries of one transcript (see `ClientSpool.settle`), once nothing they depend on can
 * still change: the client's attempts of the transcript (each settled by its own answer), the writes other clients
 * sent for its keys before they were held, and the drops and moves of its key. An attempt whose read-back failed is
 * read first: a create it made installs the transcript. While the store refuses, try again on a timer with backoff,
 * until it accepts or the exit coordinator's bound passes.
 */
async function adopt(client: string, spool: ClientSpool, transcriptSpool: TranscriptSpool): Promise<SpoolOutcome> {
	const transcript = transcriptSpool.transcript;
	// Each wait is bounded as a refusal is: at the exit's bound the transcript is reported held.
	const waited = async (work: Promise<unknown> | undefined, what: string): Promise<boolean> => {
		if (!work || (await settlesBeforeExitBound(work))) return true;
		logger.error(`Session storage thread: ${what} was unanswered until exit; its spooled entries were not written`, {
			client,
			path: transcript.key,
			entries: spool.pendingCount(transcriptSpool),
		});
		return false;
	};
	const attempts = spool.attemptsFor(transcript);
	const answered = attempts.length > 0 ? Promise.all(attempts.map(attempt => attempt.answered)) : undefined;
	if (!(await waited(answered, "a dead client's whole-body write"))) return "held";
	const work = obligationKeys(transcript).flatMap(key => [...(pathWork.get(key) ?? [])]);
	if (!(await waited(work.length > 0 ? Promise.all(work) : undefined, "a write another client sent for the path"))) {
		return "held";
	}
	let delayMs = ADOPT_RETRY_FIRST_MS;
	for (let attempt = 1; ; attempt++) {
		// A drop or a move of the key in flight decides first: where the transcript is, and whether it still is.
		const structural = records.get(transcript.key);
		if (structural && !(await waited(structuralWork([structural]), "a drop or a move of the session"))) return "held";
		const entries = spool.pendingCount(transcriptSpool);
		const path = transcript.key;
		try {
			const s = store;
			if (!s) throw new Error("session storage thread: the store is not open");
			// An attempt the store answered whose read of its destination failed: read it now, and write nothing while
			// the read fails (retried as a refusal is).
			for (const unread of spool.attemptsFor(transcript)) await spool.reconcile(unread, s);
			// A synchronous write of the key this thread runs from now stops this adoption's write (before its appends
			// start, or at a create's publish), and the adoption reads the key again.
			const admitted = records.get(path)?.admitted ?? 0;
			const outcome = await spool.settle(s, transcriptSpool, () => (records.get(path)?.admitted ?? 0) === admitted);
			if (outcome === "diverged") {
				logger.error(
					"Session storage thread: a dead client's spooled entries do not follow the stored session, or another transcript replaced it; nothing was written",
					{ client, path, entries },
				);
			} else if (outcome === "dropped") {
				logger.info(
					"Session storage thread: a dead client's session is gone from the store; its spooled entries were not written",
					{ client, path, entries },
				);
			} else if (outcome === "held") {
				logger.error(
					"Session storage thread: whether a dead client's session is still stored is unknown; its spooled entries were not written",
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
			// would hold the key open, and with it every call of every client that names it.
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
			const forget = wakeAdoptions.on(resolve);
			await timer;
			clearTimeout(handle);
			forget();
			delayMs = Math.min(delayMs * 2, ADOPT_RETRY_MAX_MS);
		}
	}
}

/**
 * The client is gone: admit nothing more from it, then give back everything it took. Its writer handles are revoked.
 * Before anything awaits, its claims and path holds pass to a takeover, and the takeover holds every key it depends
 * on: each key of each transcript the client holds spooled entries of ({@link obligationKeys}), and the destination
 * of each whole-body write of its still unresolved. A call of any client that names a held key waits until the
 * takeover ended (a synchronous body write runs, and makes the takeover read the key again). The takeover ends its
 * iterators, closes its writers (their accepted appends are in the store's queue and land), waits for the takeovers
 * that held those keys before, writes each transcript's spooled entries after what the store holds (see
 * {@link adopt}), waits for the rest of its attempts, and only then gives the keys, holds and claims back.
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
	spool.revokeAll();
	const obligations = spool.pendingSpools();
	const affected = new Set<string>();
	for (const transcriptSpool of obligations) {
		for (const key of obligationKeys(transcriptSpool.transcript)) affected.add(key);
	}
	for (const attempt of spool.unresolved()) affected.add(attempt.destination);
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
		const prior = reservations.map(reservation => reservation.prior).filter(hold => hold !== undefined);
		const priorEnded = prior.length === 0 || (await settlesBeforeExitBound(Promise.all(prior)));
		if (!priorEnded) {
			logger.error(
				"Session storage thread: an earlier takeover of a dead client's session was unanswered until exit; its spooled entries were not written",
				{ client, paths: [...affected] },
			);
		}
		await Promise.all(
			obligations.map(async transcriptSpool => {
				let result: SpoolOutcome = "held";
				try {
					if (priorEnded) result = await adopt(client, spool, transcriptSpool);
				} catch (err) {
					// The adoption itself failed (not the store refusing, which `adopt` retries): end it anyway. A key
					// left held holds every later call of every client that names it.
					logger.error("Session storage thread: a dead client's adoption failed; its entries were not written", {
						client,
						path: transcriptSpool.transcript.key,
						err,
					});
				} finally {
					adoptionOutcomes[result]++;
					spool.forget(transcriptSpool);
				}
			}),
		);
		// The client's other attempts settle by their own answers before the keys they go to are given back.
		const rest = spool.unresolved();
		if (rest.length > 0) await settlesBeforeExitBound(Promise.all(rest.map(attempt => attempt.answered)));
	})()
		.catch(err => logger.error("Session storage thread: a closed client's takeover failed", { client, err }))
		.finally(() => {
			for (const reservation of reservations) reservation.release();
			for (const [path, count] of holds) {
				for (let i = 0; i < count; i++) store?.releasePath?.(path);
			}
			for (const release of claims) releaseQuietly(client, release);
			closingSpools.delete(spool);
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
		sharedWithoutLease: s.sharedWithoutLease === true,
		idLookupFallback: s.idLookupFallback,
		blobTier: tier !== undefined,
		blobTierMethods,
	};
}

async function open(init: StorageThreadInit): Promise<void> {
	death = new Int32Array(init.death);
	const { dsn, poolMax, idleTimeoutSeconds, createTable, openOnFirstUse, source, dsnFile, holder } = init.options;
	dropDeadlineMs = init.options.dropDeadlineMs ?? DROP_DEADLINE_MS;
	let ready: StorageThreadReady;
	try {
		// PostgreSQL opens only through postgres.js, as `./session-storage-config` opens it.
		const client = isPostgresUrl(dsn)
			? new PostgresStoreClient(dsn, { max: poolMax, idleTimeoutSeconds })
			: new SQL(dsn, { max: poolMax, idleTimeout: idleTimeoutSeconds });
		const options = { client, claims: true, createTable, holder };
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
