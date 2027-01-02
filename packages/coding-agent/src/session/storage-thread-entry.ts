/**
 * The session storage thread (a Bun worker started by `./storage-thread-host`).
 *
 * It opens the process's one PostgreSQL or MySQL/MariaDB session store exactly as main opened it before (same client
 * options, claims on, `createTable`, deferred open for `--no-session`) and serves one `RpcLink` per client: main's,
 * and one per subagent worker, each over a `MessageChannel` of its own (`./storage-thread-protocol`). The store's
 * pool, claims, lease heartbeat, index and per-path write order all live here, so a busy main thread or worker delays
 * neither the heartbeat nor another thread's writes.
 *
 * Per client it keeps the resources the client took (writers, claims, path holds, open iterators). When main says a
 * client is gone (its worker ended), the client's link is closed first, so nothing new is admitted, then its open
 * writers are closed (their accepted appends are in the store's queue already and land), its iterators are ended,
 * its holds dropped and its claims released.
 *
 * Its own fatal error path sets the shared death word before the thread ends, so a client blocked in a synchronous
 * call stops at once; main then ends the process (R-death, see the host).
 */
import "../thread/worker-log-install";
import { parentPort } from "node:worker_threads";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { SQL } from "bun";
import { type RpcFrame, RpcLink, rpcSync } from "../thread/rpc";
import type { SessionBlobTier } from "./blob-store";
import { sessionOpenFailure } from "./session-open-failure";
import type { SessionStorage, SessionStorageWriter, TranscriptDirectorySnapshot } from "./session-storage";
import { isPostgresUrl, PostgresStoreClient } from "./sql-postgres-client";
import { SqlSessionStorage } from "./sql-session-storage";
import { describeThreadError } from "./storage-thread-errors";
import {
	BLOB_TIER_OPTIONAL_METHODS,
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
	/** Set when this client's close began: a claim it acquires after that is given back at once. */
	closed: boolean;
}

let death: Int32Array | undefined;
let store: SessionStorage | undefined;
const peers = new Map<string, Peer>();
const pendingClients: StorageServerEnds[] = [];
const writers = new WeakSet<object>();
const snapshots = new WeakSet<object>();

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
			const { guard, ...rest } = options ?? {};
			return guard
				? fn.call(s, path, body, { ...rest, commitGuard: () => Atomics.load(guard.word, 0) === 1 })
				: fn.call(s, path, body, options);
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
		closed: false,
	};
	link.exportClass<SessionStorageWriter, StorageWriterProtocol>(
		STORAGE_WRITER_KIND,
		(v): v is SessionStorageWriter => typeof v === "object" && v !== null && writers.has(v),
		{
			appendSync: (w, line) => w.appendSync?.(line),
			append: (w, line) => w.append(line),
			flush: w => w.flush(),
			flushSync: w => w.flushSync?.(),
			isOpen: w => w.isOpen(),
			removedWithDirectory: w => w.removedWithDirectory?.() ?? false,
			close: async w => {
				try {
					await w.close();
				} finally {
					peer.writers.delete(w);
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
	link.handle("op", (method, args) => dispatch(peer, method, args));
	link.handle("admissionPending", () => {
		const pending = store?.waitForAppendAdmission?.();
		pending?.catch(() => {});
		return pending !== undefined;
	});
	link.handle("drainAndRelease", async boundMs => {
		const s = store;
		if (!s) return { drained: true, released: true };
		// One bound for every step, so the outcome comes back within it and main's own exit hold, which is that bound
		// and the time to send the outcome (STORAGE_EXIT_REPORT_MS), never ends first.
		const deadline = performance.now() + boundMs;
		const left = (): number => deadline - performance.now();
		// R-exit: every other client is gone or going (the pool ended its workers): close each here, so what it took is
		// given back before the store drains and releases, whatever order main's messages arrive in.
		for (const other of peers.keys()) if (other !== peer.client) void closePeer(other);
		const drained = await within(
			s.drain().catch((error: unknown) => {
				logger.warn("Session storage thread: the exit drain took a write failure", { err: error });
				throw error;
			}),
			left(),
		);
		// Released only when the store confirmed it: a store whose release answers `false` (a lease row it could not
		// delete in its bound, in this release or an earlier one: a closed client's claim, a release the drain waited
		// for) or fails reads as not released; one that answers nothing reads as released.
		const released = s.releaseHeldClaims
			? await withinValue(s.releaseHeldClaims(), left()).then(
					answer => answer !== TIMED_OUT_OR_FAILED && answer !== false,
				)
			: true;
		return { drained, released };
	});
	link.handle("blobTier", () => store?.blobTier);
	link.handle("ping", nonce => nonce);
	peers.set(ends.client, peer);
}

/**
 * The client is gone: admit nothing more from it, then give back everything it took: its iterators end, its writers
 * close (their accepted appends are in the store's queue and land), its holds drop and its claims are released.
 */
async function closePeer(client: string): Promise<void> {
	const peer = peers.get(client);
	if (!peer) return;
	peer.closed = true;
	peers.delete(client);
	peer.link.close(`client ${client} closed`);
	const claims = [...peer.claims];
	const holds = [...peer.holds];
	peer.claims.clear();
	peer.holds.clear();
	try {
		for (const iterator of peer.iterators) await iterator.end().catch(() => {});
		for (const writer of peer.writers) {
			try {
				await writer.close();
			} catch (err) {
				logger.warn("Session storage thread: a closed client's writer failed to close", { client, err });
			}
		}
		peer.writers.clear();
		for (const [path, count] of holds) {
			for (let i = 0; i < count; i++) store?.releasePath?.(path);
		}
		for (const release of claims) releaseQuietly(client, release);
	} catch (err) {
		logger.error("Session storage thread: giving back a closed client's resources failed", { client, err });
	}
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
	const { dsn, poolMax, idleTimeoutSeconds, createTable, openOnFirstUse, source, dsnFile, holder } = init.options;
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
