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
 * - a pin owner (`pinOwner`, the `owner` of `pinRevision`) crosses as this client's number for it, one per object,
 *   which the storage thread maps back to one object of its own; a pinned refusal crosses with the thread's number
 *   for it, which `dropRecoveredRefusal` sends back.
 *
 * The client mirrors the opened store's optional members exactly: the storage thread reports them at open.
 */
import "./storage-thread-errors";
import { ConcatSink } from "@oh-my-pi/pi-utils";
import { type RemoteObject, type RpcFrame, RpcLink } from "../thread/rpc";
import type { SessionBlobSweep, SessionBlobTier } from "./blob-store";
import type { SessionStorageChunk, SessionStorageFullRead, SessionStorageIndexEntry } from "./indexed-session-storage";
import type { JournalRevision, JournalTag } from "./journal-revision";
import {
	deliverSessionCoordination,
	type SessionAcquireOptions,
	type SessionClaimHolder,
	type SessionClaimOptions,
	type SessionCoordination,
	type SessionLine,
	type SessionStorage,
	type SessionStorageScope,
	type SessionStorageStat,
	type SessionStorageWriteOptions,
	type SessionDeleteBase,
	type SessionWriteConflictError,
	type SessionWriteOwner,
	type SessionStorageWriter,
	type TranscriptDirectorySnapshot,
	type TranscriptIndexSnapshot,
	type WriteTextAtomicOptions,
} from "./session-storage";
import type { SessionTitleUpdate } from "./session-title-slot";
import {
	BLOB_TIER_OPTIONAL_METHODS,
	carriedRefusalId,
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
	type StorageExitOutcome,
	type StorageIteratorProtocol,
	type StorageServerApi,
	type StorageOwnerToken,
	type StorageSnapshotProtocol,
	type StorageWriterProtocol,
} from "./storage-thread-protocol";
import type { SpoolEntry } from "./storage-thread-spool";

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
	 * counts as made ({@link RemoteSessionStorage.spoolAccept}), so the worker's death loses none of them.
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
	readonly idLookupFallback?: "list" | "none";
	readonly comparesTags?: boolean;
	readonly blobTier?: SessionBlobTier;
	/** Which thread this client serves, e.g. `main` or `w2`. */
	readonly client: string;
	/** Shared with the managers of main and the other workers through the storage thread. */
	readonly coordination: SessionCoordination;
	/**
	 * Hand entries a manager made on `path` to the storage thread's spool (`./storage-thread-spool`); the call waits
	 * for the thread's acceptance, so an entry counts as made only once the thread owns it. Answers whether the thread
	 * kept them (`false`: the path's session is being dropped). Present only on a subagent worker's client: main's
	 * death is the process's.
	 */
	readonly spoolAccept?: (
		path: string,
		entries: readonly SpoolEntry[],
		prefix: string | undefined,
		materialize: boolean,
	) => boolean;
	readonly #link: ClientLink;
	readonly #guards = new Set<GuardEntry>();
	#guardCheckQueued = false;
	/** This client's number for each pin owner it sent ({@link StorageOwnerToken}). */
	readonly #ownerTokens = new WeakMap<object, number>();
	#nextOwnerToken = 1;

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
		if (capabilities.idLookupFallback !== undefined) this.idLookupFallback = capabilities.idLookupFallback;
		if (capabilities.comparesTags) this.comparesTags = true;
		// Mirror the opened store's optional members: an absent one reads `undefined` here, as on the store.
		const present = new Set(capabilities.methods);
		for (const name of STORAGE_MIRRORED_METHODS) {
			if (!present.has(name)) Object.defineProperty(this, name, { value: undefined });
		}
		for (const name of STORAGE_UNSERVED_METHODS) Object.defineProperty(this, name, { value: undefined });
		if (capabilities.blobTier) this.blobTier = this.#link.callSync("blobTier") as SessionBlobTier;
		if (options.spool) {
			this.spoolAccept = (path, entries, prefix, materialize) =>
				this.#link.callSync("spoolAccept", path, entries, prefix, materialize);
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

	/** `owner` on the wire: this client's number for it, the same for every call that names it. */
	#owner(owner: object): StorageOwnerToken {
		let token = this.#ownerTokens.get(owner);
		if (token === undefined) {
			token = this.#nextOwnerToken++;
			this.#ownerTokens.set(owner, token);
		}
		return { ownerToken: token };
	}

	/** `args` as they cross: an options argument's `pinOwner` ({@link SessionWriteOwner}) goes as its number. */
	#toWire(args: unknown[]): unknown[] {
		let mapped: unknown[] | undefined;
		for (let i = 0; i < args.length; i++) {
			const arg = args[i];
			if (typeof arg !== "object" || arg === null || Array.isArray(arg)) continue;
			const pinOwner: unknown = Reflect.get(arg, "pinOwner");
			if (typeof pinOwner !== "object" || pinOwner === null) continue;
			(mapped ??= args.slice())[i] = { ...arg, pinOwner: this.#owner(pinOwner) };
		}
		return mapped ?? args;
	}

	#sync<T>(method: string, ...args: unknown[]): T {
		this.beforeCall();
		const result = this.#link.callSync("op", method, this.#toWire(args)) as T;
		this.afterSyncCall();
		return result;
	}

	#async<T>(method: string, ...args: unknown[]): Promise<T> {
		this.beforeCall();
		return this.#link.call("op", method, this.#toWire(args)) as Promise<T>;
	}

	async #guarded(
		method: string,
		path: string,
		body: unknown,
		options: WriteTextAtomicOptions | undefined,
	): Promise<void> {
		const { commitGuard, ...rest } = options ?? {};
		if (!commitGuard) return this.#async(method, path, body, options);
		if (!commitGuard()) return;
		const word = new Int32Array(new SharedArrayBuffer(4));
		word[0] = 1;
		const entry: GuardEntry = { guard: commitGuard, word };
		this.#guards.add(entry);
		try {
			await this.#async(method, path, body, { ...rest, guard: { word } });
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
		this.#sync("writeTextSync", path, content, options);
	}
	writeLinesSync?(path: string, lines: Iterable<SessionLine>, options?: SessionStorageWriteOptions): void {
		this.#sync("writeLinesSync", path, lineArray(lines), options);
	}
	updateSessionTitle(path: string, update: SessionTitleUpdate, options?: SessionWriteOwner): Promise<void> {
		return options === undefined
			? this.#async("updateSessionTitle", path, update)
			: this.#async("updateSessionTitle", path, update, options);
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
	refresh?(scope?: SessionStorageScope): Promise<void> {
		return this.#async("refresh", scope);
	}
	load?(scope: SessionStorageScope): Promise<void> {
		return this.#async("load", scope);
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
	findPathsByIdPrefix?(prefix: string): Promise<SessionStorageIndexEntry[] | undefined> {
		return this.#async("findPathsByIdPrefix", prefix);
	}
	refreshAndFindPathsById?(...args: unknown[]): Promise<SessionStorageIndexEntry[] | undefined> {
		return this.#async("refreshAndFindPathsById", ...args);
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
	readStoredSlices?(...args: unknown[]): Promise<never> {
		return this.#async("readStoredSlices", ...args);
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
	 * one): `visit` is the caller's, which the storage thread must not call back synchronously.
	 */
	async scanLines?(path: string, visit: (line: string) => boolean): Promise<void> {
		const chunks: AsyncIterable<Uint8Array> | Uint8Array[] = this.readChunks
			? this.#chunks<Uint8Array>([path, 0])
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
	rename(path: string, nextPath: string, options?: SessionWriteOwner): Promise<void> {
		return options === undefined
			? this.#async("rename", path, nextPath)
			: this.#async("rename", path, nextPath, options);
	}
	renameNoReplace?(path: string, nextPath: string, options?: SessionWriteOwner): Promise<void> {
		return options === undefined
			? this.#async("renameNoReplace", path, nextPath)
			: this.#async("renameNoReplace", path, nextPath, options);
	}
	unlink(path: string): Promise<void> {
		return this.#async("unlink", path);
	}
	deleteSessionWithArtifacts(
		sessionPath: string,
		options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string } & SessionDeleteBase,
	): Promise<void> {
		return this.#async("deleteSessionWithArtifacts", sessionPath, options);
	}
	claimSession?(sessionId: string, sessionPath: string, options?: SessionClaimOptions): (() => void) | null {
		const release = this.#sync<(() => void) | null>("claimSession", sessionId, sessionPath, options);
		return release && this.#release(release);
	}
	updateSessionOwner?(
		sessionId: string,
		sessionPath: string,
		options: { draftCwd: string; draftDirectories: readonly string[] },
	): void {
		this.#sync("updateSessionOwner", sessionId, sessionPath, options);
	}
	async acquireSessionClaim?(
		sessionId: string,
		sessionPath: string,
		options?: SessionAcquireOptions,
	): Promise<(() => void) | null> {
		const release = await this.#async<(() => void) | null>("acquireSessionClaim", sessionId, sessionPath, options);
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
	isSessionOwnedElsewhere?(sessionPath: string): boolean {
		return this.#sync("isSessionOwnedElsewhere", sessionPath);
	}
	retargetWriterClaim?(sessionId: string, sessionPath: string): void {
		this.#sync("retargetWriterClaim", sessionId, sessionPath);
	}
	releaseHeldClaims?(): Promise<boolean | undefined> {
		return this.#async("releaseHeldClaims");
	}
	openWriter(
		path: string,
		options?: {
			flags?: "a" | "w";
			onError?: (err: Error) => void;
			managed?: boolean;
			expectedIdentity?: string;
			pinOwner?: object;
		},
	): SessionStorageWriter {
		return this.#sync("openWriter", path, options);
	}
	drain(path?: string): Promise<void> {
		return this.#async("drain", path);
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
	readStoredRevision?(path: string): Promise<JournalRevision> {
		return this.#async("readStoredRevision", path);
	}
	pinRevision?(path: string, revision: { size: number; tag: JournalTag }, owner: object): void {
		this.#sync("pinRevision", path, { size: revision.size, tag: revision.tag }, this.#owner(owner));
	}
	unpinRevision?(path: string, owner: object): void {
		this.#sync("unpinRevision", path, this.#owner(owner));
	}
	holdsPin?(path: string, owner: object): boolean {
		return this.#sync("holdsPin", path, this.#owner(owner));
	}
	/**
	 * The store forgets the refusal `refusal` is a copy of: it carries the storage thread's number for it
	 * ({@link carriedRefusalId}). A copy without one (an error the thread never sent as a pinned refusal) names no
	 * refusal the store holds, so nothing is forgotten, as on the store itself.
	 */
	dropRecoveredRefusal?(refusal: SessionWriteConflictError): void {
		const id = carriedRefusalId(refusal);
		if (id !== undefined) this.#sync("dropRecoveredRefusal", id);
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
