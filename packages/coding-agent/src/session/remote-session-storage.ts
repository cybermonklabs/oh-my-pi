/**
 * A thread's client of the session storage thread (`./storage-thread-entry`): main's default store, and each
 * subagent worker's, when sessions live in PostgreSQL or MySQL/MariaDB.
 *
 * Every `SessionStorage` member forwards to the one store on the storage thread over this client's own link:
 * synchronous members with `callSync` (the caller blocks on the storage thread, which answers from the store's index,
 * never on main), asynchronous ones with `call`. All calls of one client go in order on its one port, so its writes,
 * claims and releases reach the store in the order it made them, as on one thread.
 *
 * Adapters for what cannot cross as it is:
 * - an atomic write's `commitGuard` (a callback the storage thread must not call back synchronously) crosses as a
 *   shared word the store reads at each publication fence; this client clears the word once the caller's guard
 *   answers false, which it checks before every later call it sends, after every synchronous call, and when the
 *   caller says its guards changed (`commitGuardsChanged`: a manager's seal, after which it may send nothing);
 * - a session scan's `files` crosses as the list it returns when the scan is sent, and is read again after each
 *   scan of the storage thread until it names no session the last scan did not;
 * - lines iterables are materialized here and sent as arrays;
 * - a chunked read is a local async iterable over an iterator object the storage thread keeps, whose early `return`
 *   is forwarded (a MySQL/MariaDB read holds a reserved connection until it ends); `scanLines` runs here over it;
 * - a writer, a claim's release, a directory snapshot and the blob tier are proxies of objects the storage thread
 *   keeps; the blob tier's `store` is a notification on the same port, so it is admitted before any later transcript
 *   write that names its blob;
 * - a callback in an option (a claim's `onLost`, a write's `onPublished`) is called back asynchronously;
 * - every object a caller passes (an option bag, a scope, a title update, a spooled entry) crosses key by key through
 *   an encoder that names each key of its type (`OptionEncoder`, `wireEntry`): a key with no encoder fails the type
 *   check, and one a caller passes anyway is refused with the method and the key. A directory snapshot goes back only
 *   to the thread that made it, and the shared coordination carries primitives alone (`SessionCoordinationValue`).
 *
 * The client mirrors the opened store's optional members exactly: the storage thread reports them at open.
 */
import "./storage-thread-errors";
import { ConcatSink, logger } from "@oh-my-pi/pi-utils";
import { isRpcProxy, type RemoteObject, type RpcFrame, RpcLink } from "../thread/rpc";
import type { SessionBlobSweep, SessionBlobTier } from "./blob-store";
import type {
	SessionStorageChunk,
	SessionStorageFullRead,
	SessionStorageIndexEntry,
	SessionStorageReadTitle,
} from "./indexed-session-storage";
import {
	deliverSessionCoordination,
	SCAN_LINES_READ_BYTES,
	type SessionAcquireOptions,
	type SessionArtifactPaths,
	type SessionClaimHolder,
	type SessionClaimOptions,
	type SessionCoordination,
	type SessionLine,
	type SessionOwnerUpdate,
	type SessionStorage,
	type SessionStorageScope,
	type SessionStorageStat,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type SessionWriterAttach,
	type SessionWriterEntry,
	type SessionWriterHandle,
	type SessionWriterOptions,
	type TranscriptDirectorySnapshot,
	type TranscriptIndexSnapshot,
	type WriteTextAtomicOptions,
} from "./session-storage";
import type { SessionTitleUpdate } from "./session-title-slot";
import {
	BLOB_TIER_OPTIONAL_METHODS,
	carriedRefusalPath,
	STORAGE_BLOB_TIER_KIND,
	STORAGE_ITERATOR_KIND,
	STORAGE_MIRRORED_METHODS,
	STORAGE_SNAPSHOT_KIND,
	STORAGE_UNSERVED_METHODS,
	STORAGE_WRITER_KIND,
	type StorageBlobTierProtocol,
	type StorageCapabilities,
	type StorageClientApi,
	type StorageClientEnds,
	type StorageClientMember,
	type StorageExitOutcome,
	type StorageIteratorProtocol,
	type StorageServerApi,
	type StorageSnapshotProtocol,
	type StorageWriterProtocol,
} from "./storage-thread-protocol";

type ClientLink = RpcLink<StorageClientApi, StorageServerApi>;

/**
 * How long one synchronous storage call may wait for its reply. A call that misses it fails to its own caller; it
 * does not make the thread dead (R-death), because the client first probes the thread for a sign of life
 * ({@link STORAGE_SYNC_PROBE_MS}).
 */
export const STORAGE_SYNC_DEADLINE_MS = 60_000;

/**
 * How long the liveness probe of a sync call that missed its deadline waits for the thread's `ping`. The thread serves
 * it synchronously, so only a thread that serves no frame at all misses it, which is the death the shared word is for.
 */
export const STORAGE_SYNC_PROBE_MS = 5_000;

/** A copy of `data`'s bytes alone: a view would clone its whole backing buffer across the port. */
const ownBytes = (data: Uint8Array): Uint8Array => new Uint8Array(data);

/** A lines iterable as an array the port can carry; a byte line is copied out of its backing buffer. */
function lineArray(lines: Iterable<SessionLine>): SessionLine[] {
	return Array.from(lines, line => (typeof line === "string" ? line : ownBytes(line)));
}

/** A value the port copies as it is: no function and no class instance. */
type WireData = string | number | boolean | null | readonly WireData[];

/** An option the storage thread reads as a copy. */
const copied = <V extends WireData>(value: V): V => value;
/** An option the link sends as a callback: the thread's call of it runs on this thread. */
const callback = <V extends (...args: never[]) => unknown>(value: V): V => value;

/**
 * How each option of a bag the client forwards crosses to the storage thread. It names every key of `T`, so a key
 * added to `T` fails the type check at its encoder until someone writes how that key crosses: an object that is not
 * plain data (a class instance, such as a session manager) cannot be copied across the port.
 */
type OptionEncoder<T> = { readonly [K in keyof T]-?: (value: Exclude<T[K], undefined>) => unknown };

/**
 * `options` as the storage thread receives it, each key through its encoder. A key the encoder does not name (a caller
 * passed more than its type says) throws, naming the method and the key: no key is dropped or sent unencoded. A method
 * that answers with a promise rejects with that error; a synchronous one throws it.
 */
function encodeOptions<T extends object>(
	method: string,
	encoder: OptionEncoder<NoInfer<T>>,
	options: T,
): Record<string, unknown> {
	const wire: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(options)) {
		const encode: unknown = Object.hasOwn(encoder, key) ? Reflect.get(encoder, key) : undefined;
		if (typeof encode !== "function") {
			throw new TypeError(`${method}: the storage thread client has no encoder for option ${key}`);
		}
		wire[key] = value === undefined ? undefined : encode(value);
	}
	return wire;
}

const WRITE_OPTIONS: OptionEncoder<SessionStorageWriteOptions> = {
	expectedSize: copied,
	expectedIdentity: copied,
	onPublished: callback,
	writerHandle: copied,
};
/** `commitGuard` never crosses: the client sends a shared word in its place (see `#guarded`). */
const ATOMIC_WRITE_OPTIONS: OptionEncoder<Omit<WriteTextAtomicOptions, "commitGuard">> = { ...WRITE_OPTIONS };
const ARTIFACT_PATHS: OptionEncoder<SessionArtifactPaths> = {
	historyDbPath: copied,
	statsDbPath: copied,
	recapJournalPath: copied,
};
const CLAIM_OPTIONS: OptionEncoder<SessionClaimOptions> = {
	writer: copied,
	handover: copied,
	draftCwd: copied,
	draftDirectories: copied,
	managed: copied,
	onLost: callback,
};
const OWNER_UPDATE: OptionEncoder<SessionOwnerUpdate> = { draftCwd: copied, draftDirectories: copied };
const ACQUIRE_OPTIONS: OptionEncoder<SessionAcquireOptions> = {
	writer: copied,
	handover: copied,
	waitMs: copied,
	onWait: callback,
	onLockedOut: callback,
	onLost: callback,
};
const WRITER_OPTIONS: OptionEncoder<SessionWriterOptions> = {
	flags: copied,
	onError: callback,
	managed: copied,
	expectedIdentity: copied,
};
/** A scope of `refresh`, `load` and `refreshAndFindPathsById`. */
const SCOPE: OptionEncoder<SessionStorageScope> = { dirs: copied, paths: copied, prefixes: copied };
const TITLE_UPDATE: OptionEncoder<SessionTitleUpdate> = { title: copied, source: copied, updatedAt: copied };

/**
 * A spooled entry as it crosses: each field of `SessionWriterEntry` named once, so a field added to it fails the
 * type check here until someone writes how it crosses, and a field a caller passes anyway is refused.
 */
function wireEntry({ id, parentId, line, ...rest }: SessionWriterEntry): SessionWriterEntry {
	const [extra] = Object.keys(rest);
	if (extra !== undefined) {
		throw new TypeError(`spoolAccept: the storage thread client has no encoder for entry field ${extra}`);
	}
	return { id, parentId, line } satisfies Required<SessionWriterEntry> & Record<keyof SessionWriterEntry, WireData>;
}

/**
 * One manager's writer handle on the storage thread (`SessionStorage.attachWriter`): the thread knows it by its id,
 * on this client's link only.
 */
class RemoteWriterHandle implements SessionWriterHandle {
	readonly id: string;
	readonly #link: ClientLink;
	/** Tells the client's managers that a session delete removed the transcript at a path (`onSessionDeleted`). */
	readonly #deleted: (removed: readonly string[]) => void;
	#detached = false;

	constructor(link: ClientLink, id: string, deleted: (removed: readonly string[]) => void) {
		this.#link = link;
		this.id = id;
		this.#deleted = deleted;
	}

	accept(
		path: string,
		entries: readonly SessionWriterEntry[],
		prefix: string | undefined,
		materialize: boolean,
	): boolean {
		const kept = this.#link.callSync("spoolAccept", this.id, path, entries.map(wireEntry), prefix, materialize);
		if (kept !== "deleted") return kept;
		// A session delete the store confirmed removed the transcript: the client's managers hear of it before this
		// call returns, so none writes the session again.
		this.#deleted([path]);
		return false;
	}

	detach(): void {
		if (this.#detached) return;
		this.#detached = true;
		// A closed link has no thread to tell: the thread revoked every handle of this client at its close.
		if (!this.#link.closed) this.#link.notify("spoolDetach", this.id);
	}
}

interface GuardEntry {
	readonly guard: () => boolean;
	readonly word: Int32Array;
}

class RemoteWriter implements SessionStorageWriter {
	readonly #remote: RemoteObject<StorageWriterProtocol>;
	readonly #client: RemoteSessionStorage;

	constructor(remote: RemoteObject<StorageWriterProtocol>, client: RemoteSessionStorage) {
		this.#remote = remote;
		this.#client = client;
	}

	append(line: string): Promise<void> {
		this.#client.beforeCall();
		return this.#remote.call("append", line);
	}

	appendSync(line: string): void {
		this.#client.beforeCall();
		this.#remote.callSync("appendSync", line);
		this.#client.afterSyncCall();
	}

	flush(): Promise<void> {
		return this.#remote.call("flush");
	}

	flushSync(): void {
		this.#remote.callSync("flushSync");
	}

	isOpen(): boolean {
		return this.#remote.callSync("isOpen");
	}

	removedWithDirectory(): boolean {
		return this.#remote.callSync("removedWithDirectory");
	}

	close(): Promise<void> {
		this.#client.beforeCall();
		return this.#remote.call("close");
	}

	getError(): Error | undefined {
		return this.#remote.callSync("getError");
	}
}

class RemoteSnapshot implements TranscriptDirectorySnapshot {
	readonly #remote: RemoteObject<StorageSnapshotProtocol>;

	constructor(remote: RemoteObject<StorageSnapshotProtocol>) {
		this.#remote = remote;
	}

	observe(dir: string): void {
		this.#remote.callSync("observe", dir);
	}

	invalidate(): void {
		this.#remote.callSync("invalidate");
	}

	isCurrent(): boolean {
		return this.#remote.callSync("isCurrent");
	}
}

class RemoteIterator {
	constructor(readonly remote: RemoteObject<StorageIteratorProtocol>) {}
}

class RemoteBlobTier implements SessionBlobTier {
	readonly #remote: RemoteObject<StorageBlobTierProtocol>;

	constructor(remote: RemoteObject<StorageBlobTierProtocol>, methods: readonly string[]) {
		this.#remote = remote;
		for (const name of BLOB_TIER_OPTIONAL_METHODS) {
			if (!methods.includes(name)) Object.defineProperty(this, name, { value: undefined });
		}
	}

	#call<T>(method: string, args: unknown[]): Promise<T> {
		return this.#remote.call("call", method, args) as Promise<T>;
	}

	store(hash: string, data: Buffer, mimeType: string | undefined): void {
		this.#remote.notify("store", hash, ownBytes(data), mimeType);
	}

	sizes(hashes: readonly string[]): Promise<Map<string, number>> {
		return this.#call("sizes", [hashes]);
	}

	read(hashes: readonly string[], visit: (hash: string, data: Buffer) => Promise<void>): Promise<void> {
		const forward = (hash: string, data: Uint8Array): Promise<void> => visit(hash, Buffer.from(data));
		return this.#call("read", [hashes, forward]);
	}

	repair(hashes: readonly string[], local: (hash: string) => Promise<Buffer | null>): Promise<number> {
		const forward = async (hash: string): Promise<Uint8Array | null> => {
			const bytes = await local(hash);
			return bytes ? ownBytes(bytes) : null;
		};
		return this.#call("repair", [hashes, forward]);
	}

	reference(sessionPath: string, hashes: readonly string[]): Promise<void> {
		return this.#call("reference", [sessionPath, hashes]);
	}

	sweep(referenced: ReadonlySet<string>, beforeMs: number, apply: boolean): Promise<SessionBlobSweep> {
		return this.#call("sweep", [referenced, beforeMs, apply]);
	}

	referencesComplete?(): Promise<boolean> {
		return this.#call("referencesComplete", []);
	}

	markReferencesComplete?(): Promise<void> {
		return this.#call("markReferencesComplete", []);
	}

	backfillReferences?(sessionPath: string, hashes: readonly string[]): Promise<void> {
		return this.#call("backfillReferences", [sessionPath, hashes]);
	}

	referenced?(hashes: readonly string[]): Promise<Set<string>> {
		return this.#call("referenced", [hashes]);
	}

	referenceRoots?(): Promise<Set<string>> {
		return this.#call("referenceRoots", []);
	}

	blobParts?(hashes: readonly string[]): Promise<Map<string, string[]>> {
		return this.#call("blobParts", [hashes]);
	}
}

export interface RemoteSessionStorageOptions {
	/** The storage thread is dead, or answered neither a sync call nor the probe after it: fail-stop (see the host). */
	readonly onSyncFailure: (error: Error) => Error;
	readonly syncTimeoutMs?: number;
	/** The bound of the liveness probe a missed deadline sends (default {@link STORAGE_SYNC_PROBE_MS}). */
	readonly syncProbeMs?: number;
	/**
	 * Do not hold this thread's event loop open between calls. Main's client sets it, so a one-shot command that
	 * printed its answer exits as it does with the store on main; the ports are held again while a call waits for its
	 * answer. A worker client never sets it: its loop is its thread's life.
	 */
	readonly unreferenced?: boolean;
	/**
	 * A subagent worker's client: every entry its managers make is handed to the storage thread's spool before it
	 * counts as made, through each manager's writer handle ({@link RemoteSessionStorage.attachWriter}), so the
	 * worker's death loses none of them.
	 */
	readonly spool?: boolean;
}

/** Hold this thread's event loop open through a client's ports, or let it go (see {@link RemoteSessionStorageOptions}). */
function holdPorts(ends: StorageClientEnds, hold: boolean): void {
	for (const port of [ends.framePort, ends.replyPort] as { ref?: () => void; unref?: () => void }[]) {
		if (hold) port.ref?.();
		else port.unref?.();
	}
}

/** A client of the session storage thread; see the module doc. */
export class RemoteSessionStorage implements SessionStorage {
	readonly defersSyncPublish: boolean;
	readonly sharedWithoutLease: boolean;
	readonly idLookupFallback?: "list" | "none";
	readonly blobTier?: SessionBlobTier;
	/** Which thread this client serves, e.g. `main` or `w2`. */
	readonly client: string;
	/** Shared with the managers of main and the other workers through the storage thread. */
	readonly coordination: SessionCoordination;
	/**
	 * Attach one manager to the transcript at `path` (`SessionStorage.attachWriter`): the storage thread issues the
	 * handle, bound to the transcript the manager's load found there, or reserving the transcript the manager makes.
	 * Each entry the manager makes goes to the thread's spool through the handle before it counts as made
	 * (`./storage-thread-spool`). Present only on a subagent worker's client: main's death is the process's.
	 */
	readonly attachWriter?: (path: string, attach: SessionWriterAttach) => SessionWriterHandle;
	readonly #link: ClientLink;
	readonly #guards = new Set<GuardEntry>();
	#guardCheckQueued = false;

	/** What {@link onSessionDeleted} subscribed: each hears of the keys a session delete removed. */
	readonly #deleteListeners = new Set<(removed: readonly string[]) => void>();

	constructor(ends: StorageClientEnds, capabilities: StorageCapabilities, options: RemoteSessionStorageOptions) {
		this.client = ends.client;
		let frames: ((frame: RpcFrame) => void) | undefined;
		ends.framePort.addEventListener("message", event => frames?.((event as MessageEvent).data as RpcFrame));
		ends.framePort.start();
		this.#link = new RpcLink(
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
				name: `${ends.client}↔storage`,
				sync: { port: ends.replyPort, counter: new Int32Array(ends.counter) },
				syncTimeoutMs: options.syncTimeoutMs ?? STORAGE_SYNC_DEADLINE_MS,
				death: new Int32Array(ends.death),
				// A missed deadline asks the thread for a sign of life before anyone calls it dead (`../thread/rpc`).
				syncProbe: { method: "ping", boundMs: options.syncProbeMs ?? STORAGE_SYNC_PROBE_MS },
				onSyncFailure: options.onSyncFailure,
				onBusy: options.unreferenced ? busy => holdPorts(ends, busy) : undefined,
			},
		);
		if (options.unreferenced) holdPorts(ends, false);
		// What the managers of other threads publish reaches this thread's managers.
		this.#link.onNotify("coordEvent", (topic, payload) => deliverSessionCoordination(topic, payload, this));
		// A delete the storage thread confirmed: this client's managers end the transcripts it removed.
		this.#link.onNotify("sessionDeleted", removed => this.#reportSessionDeleted(removed));
		this.coordination = {
			put: (table, key, value) => this.#link.notify("coordPut", table, key, value),
			get: (table, key) => this.#link.call("coordGet", table, key),
			whenClear: (table, key) => this.#link.call("coordWhenClear", table, key),
			publish: (topic, payload) => this.#link.notify("coordPublish", topic, payload),
		};
		this.#link.importClass<SessionStorageWriter, StorageWriterProtocol>(
			STORAGE_WRITER_KIND,
			remote => new RemoteWriter(remote, this),
		);
		this.#link.importClass<TranscriptDirectorySnapshot, StorageSnapshotProtocol>(
			STORAGE_SNAPSHOT_KIND,
			remote => new RemoteSnapshot(remote),
		);
		this.#link.importClass<RemoteIterator, StorageIteratorProtocol>(
			STORAGE_ITERATOR_KIND,
			remote => new RemoteIterator(remote),
		);
		this.#link.importClass<SessionBlobTier, StorageBlobTierProtocol>(
			STORAGE_BLOB_TIER_KIND,
			remote => new RemoteBlobTier(remote, capabilities.blobTierMethods),
		);
		this.defersSyncPublish = capabilities.defersSyncPublish;
		this.sharedWithoutLease = capabilities.sharedWithoutLease;
		if (capabilities.idLookupFallback !== undefined) this.idLookupFallback = capabilities.idLookupFallback;
		// Mirror the opened store's optional members: an absent one reads `undefined` here, as on the store.
		const present = new Set(capabilities.methods);
		for (const name of STORAGE_MIRRORED_METHODS) {
			if (!present.has(name)) Object.defineProperty(this, name, { value: undefined });
		}
		for (const name of STORAGE_UNSERVED_METHODS) Object.defineProperty(this, name, { value: undefined });
		if (capabilities.blobTier) this.blobTier = this.#link.callSync("blobTier") as SessionBlobTier;
		if (options.spool) {
			this.attachWriter = (path, { session, create }) =>
				new RemoteWriterHandle(this.#link, this.#link.callSync("spoolAttach", path, session, create), removed =>
					this.#reportSessionDeleted(removed),
				);
		}
	}

	/**
	 * Hear of the keys a session delete removed (`deleteSessionWithArtifacts`, not a plain unlink): a delete the
	 * storage thread confirmed, of any client. A client whose managers hold writer handles hears of a removed
	 * transcript's key at the first entry one of them hands to it; any other client hears of the key and the keys under
	 * its directory the thread held, before the delete answers. Returns the unsubscribe; a listener's error is logged.
	 */
	onSessionDeleted(listener: (removed: readonly string[]) => void): () => void {
		this.#deleteListeners.add(listener);
		return () => this.#deleteListeners.delete(listener);
	}

	/** Tell each {@link onSessionDeleted} listener the keys a session delete removed; a listener's error is logged. */
	#reportSessionDeleted(removed: readonly string[]): void {
		for (const listener of this.#deleteListeners) {
			try {
				listener(removed);
			} catch (err) {
				logger.warn("Session storage thread client: a session-delete listener failed", { removed, err });
			}
		}
	}

	/** Whether the link is closed (the storage thread or this client went away). */
	get closed(): boolean {
		return this.#link.closed;
	}

	/** Close this client's link; pending calls reject. */
	close(reason: string): void {
		this.#link.close(reason);
	}

	/** Liveness probe of the storage thread. */
	ping(nonce: number): Promise<number> {
		return this.#link.call("ping", nonce);
	}

	/**
	 * Main's exit coordinator: adopt closed clients' spooled entries, drain the store and release its claims, all within
	 * the one bound `boundMs`.
	 */
	drainAndRelease(boundMs: number): Promise<StorageExitOutcome> {
		return this.#link.call("drainAndRelease", boundMs);
	}

	/**
	 * Before any call this client sends: clear the shared word of each in-flight atomic write whose guard now answers
	 * false, so the store refuses its publication at the next fence (see the module doc).
	 */
	beforeCall(): void {
		for (const entry of this.#guards) {
			if (entry.guard()) continue;
			Atomics.store(entry.word, 0, 0);
			this.#guards.delete(entry);
		}
	}

	/**
	 * {@link SessionStorage.commitGuardsChanged}: a guard of this client's caller turned false with no call of this
	 * client after it (a manager's seal), so read the guards now; the store refuses a publication whose word is clear.
	 */
	commitGuardsChanged(): void {
		this.beforeCall();
	}

	/** After a synchronous call: check the guards again once the caller's current step has run. */
	afterSyncCall(): void {
		if (this.#guards.size === 0 || this.#guardCheckQueued) return;
		this.#guardCheckQueued = true;
		queueMicrotask(() => {
			this.#guardCheckQueued = false;
			this.beforeCall();
		});
	}

	#sync<T>(method: string, ...args: unknown[]): T {
		this.beforeCall();
		const result = this.#link.callSync("op", method, args) as T;
		this.afterSyncCall();
		return result;
	}

	#async<T>(method: string, ...args: unknown[]): Promise<T> {
		this.beforeCall();
		return this.#link.call("op", method, args) as Promise<T>;
	}

	async #guarded(
		method: string,
		path: string,
		body: unknown,
		options: WriteTextAtomicOptions | undefined,
	): Promise<void> {
		const { commitGuard, ...rest } = options ?? {};
		const wire = options && encodeOptions(method, ATOMIC_WRITE_OPTIONS, rest);
		if (!commitGuard) return this.#async(method, path, body, wire);
		if (!commitGuard()) return;
		const word = new Int32Array(new SharedArrayBuffer(4));
		word[0] = 1;
		const entry: GuardEntry = { guard: commitGuard, word };
		this.#guards.add(entry);
		try {
			await this.#async(method, path, body, { ...wire, guard: { word } });
		} finally {
			this.#guards.delete(entry);
		}
	}

	async *#chunks<T>(args: unknown[]): AsyncGenerator<T> {
		const iterator = await this.#async<RemoteIterator>("readChunks", ...args);
		let finished = false;
		try {
			for (;;) {
				const next = await iterator.remote.call("next");
				if (next.done) {
					finished = true;
					return;
				}
				yield next.value as T;
			}
		} finally {
			if (!finished) await iterator.remote.call("return").catch(() => {});
		}
	}

	confirmWrites?(path: string): Promise<void> {
		return this.#async("confirmWrites", path);
	}
	ensureDirSync(dir: string): void {
		this.#sync("ensureDirSync", dir);
	}
	existsSync(path: string): boolean {
		return this.#sync("existsSync", path);
	}
	existsConfirmedSync?(path: string): boolean {
		return this.#sync("existsConfirmedSync", path);
	}
	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#sync("writeTextSync", path, content, options && encodeOptions("writeTextSync", WRITE_OPTIONS, options));
	}
	writeLinesSync?(path: string, lines: Iterable<SessionLine>, options?: SessionStorageWriteOptions): void {
		const wire = options && encodeOptions("writeLinesSync", WRITE_OPTIONS, options);
		this.#sync("writeLinesSync", path, lineArray(lines), wire);
	}
	async updateSessionTitle(path: string, update: SessionTitleUpdate): Promise<void> {
		return this.#async("updateSessionTitle", path, encodeOptions("updateSessionTitle", TITLE_UPDATE, update));
	}
	statSync(path: string): SessionStorageStat {
		return this.#sync("statSync", path);
	}
	readStoredSize?(path: string): Promise<number> {
		return this.#async("readStoredSize", path);
	}
	listFilesSync(dir: string, pattern: string): string[] {
		return this.#sync("listFilesSync", dir, pattern);
	}
	listDirsSync(dir: string, snapshot?: TranscriptDirectorySnapshot): string[] {
		// The snapshot goes back to the thread that made it, as a reference: a snapshot of another store is no copy.
		if (snapshot !== undefined && !isRpcProxy(snapshot)) {
			throw new TypeError("listDirsSync: the storage thread client takes only a snapshot the storage thread made");
		}
		return this.#sync("listDirsSync", dir, snapshot);
	}
	trackTranscriptDirectories?(): TranscriptDirectorySnapshot | undefined {
		return this.#sync("trackTranscriptDirectories");
	}
	trackTranscriptIndex?(dir: string): TranscriptIndexSnapshot | undefined {
		return this.#sync("trackTranscriptIndex", dir);
	}
	listsNothingSync?(dir: string): boolean {
		return this.#sync("listsNothingSync", dir);
	}
	async refresh?(scope?: SessionStorageScope): Promise<void> {
		return this.#async("refresh", scope && encodeOptions("refresh", SCOPE, scope));
	}
	async refreshChanged?(): Promise<void> {
		return this.#async("refreshChanged");
	}
	async load?(scope: SessionStorageScope): Promise<void> {
		return this.#async("load", encodeOptions("load", SCOPE, scope));
	}
	isLoaded?(path: string): boolean {
		return this.#sync("isLoaded", path);
	}
	holdPath?(path: string): void {
		this.#sync("holdPath", path);
	}
	releasePath?(path: string): void {
		this.#sync("releasePath", path);
	}
	listPrefixSync?(prefix: string): string[] {
		return this.#sync("listPrefixSync", prefix);
	}
	listUnderSync?(prefix: string, pattern: string): string[] {
		return this.#sync("listUnderSync", prefix, pattern);
	}
	listAllSync?(): string[] {
		return this.#sync("listAllSync");
	}
	findPathsById?(id: string): Promise<SessionStorageIndexEntry[] | undefined> {
		return this.#async("findPathsById", id);
	}
	findPathsNamedFor?(id: string): Promise<SessionStorageIndexEntry[] | undefined> {
		return this.#async("findPathsNamedFor", id);
	}
	findTitles?(words: readonly string[]): Promise<Array<{ path: string; title: string }> | undefined> {
		return this.#async("findTitles", words);
	}
	findPathsByIdPrefix?(prefix: string): Promise<SessionStorageIndexEntry[] | undefined> {
		return this.#async("findPathsByIdPrefix", prefix);
	}
	async refreshAndFindPathsById?(
		scope: SessionStorageScope,
		id: string,
		fallbackDirs?: readonly string[],
	): Promise<SessionStorageIndexEntry[] | undefined> {
		const wire = encodeOptions("refreshAndFindPathsById", SCOPE, scope);
		return this.#async("refreshAndFindPathsById", wire, id, fallbackDirs);
	}
	exists(path: string): Promise<boolean> {
		return this.#async("exists", path);
	}
	readText(path: string): Promise<string>;
	readText(path: string, view: "stored"): Promise<string | SessionStorageFullRead>;
	readText(path: string, view?: "stored"): Promise<string | SessionStorageFullRead> {
		return view === undefined ? this.#async("readText", path) : this.#async("readText", path, view);
	}
	readTextSync?(path: string): string {
		return this.#sync("readTextSync", path);
	}
	readTextRangeSync?(path: string, start: number, end: number): string {
		return this.#sync("readTextRangeSync", path, start, end);
	}
	readTextSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom?: boolean,
	): Promise<[string, string]> {
		return this.#async("readTextSlices", path, prefixBytes, suffixBytes, keepBom);
	}
	readStoredSlices?(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[head: string, tail: string, title: SessionStorageReadTitle]> {
		return this.#async("readStoredSlices", path, prefixBytes, suffixBytes);
	}
	readTextHeads?(paths: readonly string[], prefixBytes: number): Promise<Map<string, string>> {
		return this.#async("readTextHeads", paths, prefixBytes);
	}
	readStoredHeads?(paths: readonly string[], prefixBytes: number): Promise<Map<string, string>> {
		return this.#async("readStoredHeads", paths, prefixBytes);
	}
	readTextFrom?(path: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }> {
		return this.#async("readTextFrom", path, offset, maxBytes);
	}
	readChunks?(path: string, fromByte?: number): AsyncIterable<Uint8Array>;
	readChunks?(path: string, fromByte: number, view: "stored", maxBytes?: number): AsyncIterable<SessionStorageChunk>;
	readChunks?(path: string, ...rest: unknown[]): AsyncIterable<SessionStorageChunk> {
		return this.#chunks<SessionStorageChunk>([path, ...rest]);
	}
	readTextRefreshing?(path: string): Promise<string>;
	readTextRefreshing?(path: string, view: "stored"): Promise<SessionStorageFullRead>;
	readTextRefreshing?(path: string, view?: "stored"): Promise<string | SessionStorageFullRead> {
		return view === undefined
			? this.#async("readTextRefreshing", path)
			: this.#async("readTextRefreshing", path, view);
	}
	/**
	 * As `IndexedSessionStorage.scanLines`, run here over the chunked read (or the whole text, for a store without
	 * one): `visit` is the caller's, which the storage thread must not call back synchronously. The read's first page
	 * spans {@link SCAN_LINES_READ_BYTES}, as the store's own line pass asks: the fifth argument of its `readChunks`
	 * (`chunkReads` in `./indexed-session-storage`). A pass stops at an early line, and the store's default first page
	 * is 1 MiB.
	 */
	async scanLines?(path: string, visit: (line: string) => boolean): Promise<void> {
		const chunks: AsyncIterable<Uint8Array> | Uint8Array[] = this.readChunks
			? this.#chunks<Uint8Array>([path, 0, undefined, undefined, SCAN_LINES_READ_BYTES])
			: [Buffer.from(await this.readText(path), "utf-8")];
		// Each line decodes on its own; only the first, the start of the text, drops a byte order mark.
		const rest = new TextDecoder("utf-8", { ignoreBOM: true });
		let decoder = new TextDecoder();
		const lines = new ConcatSink();
		for await (const chunk of chunks) {
			for (const line of lines.appendAndFlushLines(chunk)) {
				if (visit(decoder.decode(line))) return;
				decoder = rest;
			}
		}
		visit(decoder.decode(lines.flush()));
	}
	writeText(path: string, content: string): Promise<void> {
		return this.#async("writeText", path, content);
	}
	writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		return this.#guarded("writeTextAtomic", path, content, options);
	}
	writeLinesAtomic?(path: string, lines: Iterable<SessionLine>, options?: WriteTextAtomicOptions): Promise<void> {
		return this.#guarded("writeLinesAtomic", path, lineArray(lines), options);
	}
	rename(path: string, nextPath: string): Promise<void> {
		return this.#async("rename", path, nextPath);
	}
	renameNoReplace?(path: string, nextPath: string): Promise<void> {
		return this.#async("renameNoReplace", path, nextPath);
	}
	unlink(path: string): Promise<void> {
		return this.#async("unlink", path);
	}
	async deleteSessionWithArtifacts(sessionPath: string, options?: SessionArtifactPaths): Promise<void> {
		const wire = options && encodeOptions("deleteSessionWithArtifacts", ARTIFACT_PATHS, options);
		return this.#async("deleteSessionWithArtifacts", sessionPath, wire);
	}
	claimSession?(sessionId: string, sessionPath: string, options?: SessionClaimOptions): (() => void) | null {
		const wire = options && encodeOptions("claimSession", CLAIM_OPTIONS, options);
		const release = this.#sync<(() => void) | null>("claimSession", sessionId, sessionPath, wire);
		return release && this.#release(release);
	}
	updateSessionOwner?(sessionId: string, sessionPath: string, options: SessionOwnerUpdate): void {
		const wire = encodeOptions("updateSessionOwner", OWNER_UPDATE, options);
		this.#sync("updateSessionOwner", sessionId, sessionPath, wire);
	}
	async acquireSessionClaim?(
		sessionId: string,
		sessionPath: string,
		options?: SessionAcquireOptions,
	): Promise<(() => void) | null> {
		const wire = options && encodeOptions("acquireSessionClaim", ACQUIRE_OPTIONS, options);
		const release = await this.#async<(() => void) | null>("acquireSessionClaim", sessionId, sessionPath, wire);
		return release && this.#release(release);
	}
	/** A claim's release here: the guards are checked first, as before any call, then the storage thread releases. */
	#release(release: () => void): () => void {
		return () => {
			this.beforeCall();
			release();
			this.afterSyncCall();
		};
	}
	sessionClaimLost?(sessionId: string): boolean {
		return this.#sync("sessionClaimLost", sessionId);
	}
	sessionClaimHolder?(sessionId: string): Promise<SessionClaimHolder | undefined> {
		return this.#async("sessionClaimHolder", sessionId);
	}
	boundLeaseWait?(sessionPath: string, until: number | undefined): void {
		this.#sync("boundLeaseWait", sessionPath, until);
	}
	isSessionOwnedElsewhere?(sessionPath: string, sessionId?: string): boolean {
		return this.#sync("isSessionOwnedElsewhere", sessionPath, sessionId);
	}
	retargetWriterClaim?(sessionId: string, sessionPath: string): void {
		this.#sync("retargetWriterClaim", sessionId, sessionPath);
	}
	releaseHeldClaims?(): Promise<boolean | undefined> {
		return this.#async("releaseHeldClaims");
	}
	openWriter(path: string, options?: SessionWriterOptions): SessionStorageWriter {
		return this.#sync("openWriter", path, options && encodeOptions("openWriter", WRITER_OPTIONS, options));
	}
	drain(path?: string): Promise<void> {
		return this.#async("drain", path);
	}
	/**
	 * As {@link drain} of `path`, for the writes queued on it when the thread's store is asked
	 * (`SessionStorage.drainQueued`).
	 */
	drainQueued?(path: string): Promise<void> {
		return this.#async("drainQueued", path);
	}
	/**
	 * The key the store recorded `error` under, as the thread sent it with the error ({@link carriedRefusalPath}): the
	 * store keys its answer by the error object, and only a copy reaches this client. The thread asked the store with
	 * the path of the drain that rejected with this copy, so a caller that reads the error it caught gets that
	 * drain's answer. `undefined` for an error that crossed without one (never recorded, or frozen).
	 */
	refusalPath?(error: unknown, _drained?: string): string | undefined {
		return carriedRefusalPath(error);
	}
	/**
	 * The store's session scan. `files` is a callback, which the storage thread must not call back synchronously, so
	 * the thread gets the list it returns now. Once the thread's scan of that list ends, `files` is read again: a
	 * session the caller added during the wait (a subagent's transcript) is sent and waited for too, as the store's own
	 * scan reads its callback on every pass.
	 */
	async drainSessions?(files: () => readonly string[]): Promise<void> {
		let sent: ReadonlySet<string> | undefined;
		for (;;) {
			const now = files();
			const last = sent;
			if (last && now.every(file => last.has(file))) return;
			sent = new Set(now);
			await this.#async("drainSessions", [...now]);
		}
	}
	waitForAppendAdmission?(signal?: AbortSignal): Promise<void> | undefined {
		if (!this.#link.callSync("admissionPending")) return undefined;
		return this.#async("waitForAppendAdmission", signal);
	}
}

/** A member the storage thread's lists name for a client that this class does not declare. */
type UndeclaredClientMember = Exclude<StorageClientMember, keyof RemoteSessionStorage>;

/**
 * `true` when this class declares every member the storage thread's lists name for a client. The field spells
 * the type above out, so that an error names each member (see `STORAGE_MEMBERS_LISTED`).
 */
type RemoteMembersDeclared = [UndeclaredClientMember] extends [never]
	? true
	: { undeclared: Exclude<StorageClientMember, keyof RemoteSessionStorage> };

/**
 * Compile-time guard, the other half of `STORAGE_MEMBERS_LISTED` in `./storage-thread-protocol`: this class declares
 * every member the lists name for a client, so no member the thread serves reads `undefined` here. A member that is
 * missing makes this `true` fail `check:types`, with its name in the error.
 */
export const REMOTE_MEMBERS_DECLARED: RemoteMembersDeclared = true;
