/**
 * A thread's client of the session storage thread (`./storage-thread-entry`): main's default store, and each
 * subagent worker's, when sessions live in PostgreSQL or MySQL/MariaDB.
 *
 * Every `SessionStorage` member forwards to the one store on the storage thread over this client's own link:
 * synchronous members with `callSync` (the caller blocks on the storage thread, which answers from the store's
 * index, never on main), asynchronous ones with `call`. All calls of one client go in order on its one port, so its
 * writes, claims and releases reach the store in the order it made them, as on one thread.
 *
 * Adapters for what cannot cross as it is:
 * - an atomic write's `commitGuard` (a callback the storage thread cannot call back) crosses as a shared word the
 *   store reads at each publication fence; this client clears the word once the caller's guard answers false, which
 *   it checks before every later call it sends and after every synchronous call (a manager's rewrite or release,
 *   the two things that turn its guard false, go through this client);
 * - a session scan's `files` crosses as the list it returns when the scan is sent, and its `giveUp` as a shared word
 *   this client sets once the callback answers true (see `drainSessions`); the mark of a failure the scan reports
 *   crosses as a field;
 * - lines iterables are materialized here and sent as owned strings;
 * - a chunked read is a local async iterable over an iterator object the storage thread keeps, whose early `return`
 *   is forwarded (a MySQL/MariaDB read holds a reserved connection until it ends);
 * - `scanLines` runs here over the chunked read; `deleteSessionWithArtifactsIf` and `withSessionFileLockSync` are
 *   absent (the SQL store implements neither);
 * - a writer, a claim's release, a directory snapshot and the blob tier are proxies of objects the storage thread
 *   keeps; the blob tier's `store` is a notification on the same port, so it is admitted before any later
 *   transcript write that names its blob.
 *
 * The client mirrors the opened store's optional members exactly (the storage thread reports them at open).
 */
import "./storage-thread-errors";
import { ConcatSink } from "@oh-my-pi/pi-utils";
import { type RemoteObject, type RpcFrame, RpcLink } from "../thread/rpc";
import type { SessionBlobSweep, SessionBlobTier } from "./blob-store";
import type { SessionStorageFullRead, SessionStorageIndexEntry } from "./indexed-session-storage";
import {
	deliverSessionCoordination,
	type SessionAcquireOptions,
	type SessionClaimHolder,
	type SessionClaimOptions,
	type SessionCoordination,
	type SessionStorage,
	type SessionStoragePresence,
	type SessionStorageScope,
	type SessionStorageStat,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type SessionStoreWaitsSaid,
	type SessionWriteRefusal,
	type TranscriptDirectorySnapshot,
	type WriteTextAtomicOptions,
} from "./session-storage";
import type { SessionTitleUpdate } from "./session-title-slot";
import {
	carriedRefusalPath,
	reviveScanReported,
	SCAN_SKIP_PROBE_KEY,
	STORAGE_ABSENT_METHODS,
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
	type StorageClientEnds,
	type StorageExitOutcome,
	type StorageIteratorProtocol,
	type StorageScanSkip,
	type StorageServerApi,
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
 * How long the liveness probe of a sync call that missed its deadline waits for the thread's `ping`. The thread
 * serves it synchronously, so only a thread that serves no frame at all misses it — which is the death the shared
 * word is for.
 */
export const STORAGE_SYNC_PROBE_MS = 5_000;

/**
 * How often a forwarded session scan asks its caller's `giveUp` ({@link RemoteSessionStorage.drainSessions}): the
 * interval at which the store's own scan reads it while a write waits, so a close that lost its claim stops waiting
 * as soon over the thread as on it.
 */
const DRAIN_SESSIONS_GIVE_UP_POLL_MS = 100;

/** A copy of `data`'s bytes alone: a view would clone its whole backing buffer across the port. */
const ownBytes = (data: Uint8Array): Uint8Array => new Uint8Array(data);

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

	append(line: string, spend?: unknown): Promise<void> {
		this.#client.beforeCall();
		return this.#remote.call("append", line, spend);
	}

	appendSync(line: string, spend?: unknown): void {
		this.#client.beforeCall();
		this.#remote.callSync("appendSync", line, spend);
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
	readonly remote: RemoteObject<StorageIteratorProtocol>;

	constructor(remote: RemoteObject<StorageIteratorProtocol>) {
		this.remote = remote;
	}
}

class RemoteBlobTier implements SessionBlobTier {
	readonly #remote: RemoteObject<StorageBlobTierProtocol>;

	constructor(remote: RemoteObject<StorageBlobTierProtocol>, methods: readonly string[]) {
		this.#remote = remote;
		for (const name of ["referencesComplete", "markReferencesComplete", "backfillReferences", "referenced"]) {
			if (!methods.includes(name)) Object.defineProperty(this, name, { value: undefined });
		}
	}

	store(hash: string, data: Buffer, mimeType: string | undefined): void {
		this.#remote.notify("store", hash, ownBytes(data), mimeType);
	}

	sizes(hashes: readonly string[]): Promise<Map<string, number>> {
		return this.#remote.call("call", "sizes", [hashes]) as Promise<Map<string, number>>;
	}

	read(hashes: readonly string[], visit: (hash: string, data: Buffer) => Promise<void>): Promise<void> {
		const forward = (hash: string, data: Uint8Array): Promise<void> => visit(hash, Buffer.from(data));
		return this.#remote.call("call", "read", [hashes, forward]) as Promise<void>;
	}

	repair(hashes: readonly string[], local: (hash: string) => Promise<Buffer | null>): Promise<number> {
		const forward = async (hash: string): Promise<Uint8Array | null> => {
			const bytes = await local(hash);
			return bytes ? ownBytes(bytes) : null;
		};
		return this.#remote.call("call", "repair", [hashes, forward]) as Promise<number>;
	}

	reference(sessionPath: string, hashes: readonly string[]): Promise<void> {
		return this.#remote.call("call", "reference", [sessionPath, hashes]) as Promise<void>;
	}

	sweep(referenced: ReadonlySet<string>, beforeMs: number, apply: boolean): Promise<SessionBlobSweep> {
		return this.#remote.call("call", "sweep", [referenced, beforeMs, apply]) as Promise<SessionBlobSweep>;
	}

	referencesComplete?(): Promise<boolean> {
		return this.#remote.call("call", "referencesComplete", []) as Promise<boolean>;
	}

	markReferencesComplete?(): Promise<void> {
		return this.#remote.call("call", "markReferencesComplete", []) as Promise<void>;
	}

	backfillReferences?(sessionPath: string, hashes: readonly string[]): Promise<void> {
		return this.#remote.call("call", "backfillReferences", [sessionPath, hashes]) as Promise<void>;
	}

	referenced?(hashes: readonly string[]): Promise<Set<string>> {
		return this.#remote.call("call", "referenced", [hashes]) as Promise<Set<string>>;
	}
}

export interface RemoteSessionStorageOptions {
	/** The storage thread is dead, or answered neither a sync call nor the probe after it: fail-stop (see the host). */
	readonly onSyncFailure: (error: Error) => Error;
	readonly syncTimeoutMs?: number;
	/** The bound of the liveness probe a missed deadline sends (default {@link STORAGE_SYNC_PROBE_MS}). */
	readonly syncProbeMs?: number;
	/**
	 * A subagent worker's client: every entry its managers make is handed to the storage thread's spool before it
	 * counts as made ({@link RemoteSessionStorage.spoolAccept}), so the worker's death loses none of them.
	 */
	readonly spool?: boolean;
	/**
	 * Fix 6: do not hold this thread's event loop open between calls. Main's client sets it, so a one-shot command
	 * that printed its answer exits as it does with the store on main; the ports are held again while a call waits
	 * for its answer. A worker client never sets it: its loop is its thread's life.
	 */
	readonly unreferenced?: boolean;
}

/**
 * Hold this thread's event loop open through a client's ports, or let it go. An open `MessagePort` with a listener
 * keeps the loop alive, which is right while a call waits for its answer and wrong between calls on a thread whose
 * work is done (fix 6).
 */
function holdPorts(ends: StorageClientEnds, hold: boolean): void {
	for (const port of [ends.framePort, ends.replyPort] as { ref?: () => void; unref?: () => void }[]) {
		if (hold) port.ref?.();
		else port.unref?.();
	}
}

/** A client of the session storage thread; see the module doc. */
export class RemoteSessionStorage implements SessionStorage {
	readonly crossesWorkerBoundary = true;
	readonly defersSyncPublish: boolean;
	/**
	 * Every drain and session scan this client sends is said on the storage thread while it waits: by the store,
	 * where it says that operation's waits itself (`saysOwnWaits`), else by the thread (`drainSaying` in
	 * `./storage-thread-entry`). A caller adds no line of its own, which would say the same wait a second time.
	 */
	readonly saysOwnWaits: SessionStoreWaitsSaid = { drain: true, drainSessions: true };
	readonly blobTier?: SessionBlobTier;
	/** Which thread this client serves, e.g. `main` or `w2`. */
	readonly client: string;
	/** Shared with the managers of main and the other workers through the storage thread (review fix 5). */
	readonly coordination: SessionCoordination;
	readonly #link: ClientLink;
	readonly #guards = new Set<GuardEntry>();
	#guardCheckQueued = false;
	/**
	 * Hand entries a manager made on `path` to the storage thread's spool (`./storage-thread-spool`); the call waits
	 * for the thread's acceptance, so an entry counts as made only once the thread owns it. Present only on a
	 * subagent worker's client: main's death is the process's.
	 */
	readonly spoolAccept?: (
		path: string,
		entries: readonly SpoolEntry[],
		prefix: string | undefined,
		materialize: boolean,
	) => void;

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
		// Review fix 5: what the managers of other realms publish reaches this realm's managers.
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
		// Mirror the opened store's optional members: an absent one reads `undefined` here, as on the store.
		const present = new Set(capabilities.methods);
		for (const name of [...STORAGE_SYNC_METHODS, ...STORAGE_ASYNC_METHODS, ...STORAGE_SPECIAL_METHODS]) {
			if (!present.has(name) && name !== "scanLines") Object.defineProperty(this, name, { value: undefined });
		}
		if (!present.has("readChunks")) Object.defineProperty(this, "scanLines", { value: undefined });
		for (const name of STORAGE_ABSENT_METHODS) Object.defineProperty(this, name, { value: undefined });
		if (capabilities.blobTier) this.blobTier = this.#link.callSync("blobTier") as SessionBlobTier;
		if (options.spool) {
			this.spoolAccept = (path, entries, prefix, materialize) => {
				this.#link.callSync("spoolAccept", path, entries, prefix, materialize);
			};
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
	 * Main's exit coordinator: adopt every other client's spooled entries, drain the store and release its claims,
	 * within `boundMs` each.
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

	async *#chunks(method: string, args: unknown[]): AsyncGenerator<never> {
		const iterator = await this.#async<RemoteIterator>(method, ...args);
		let finished = false;
		try {
			for (;;) {
				const next = await iterator.remote.call("next");
				if (next.done) {
					finished = true;
					return;
				}
				yield next.value as never;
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
	presenceSync(path: string): SessionStoragePresence {
		return this.#sync("presenceSync", path);
	}
	existsConfirmedSync?(path: string): boolean {
		return this.#sync("existsConfirmedSync", path);
	}
	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#sync("writeTextSync", path, content, options);
	}
	writeLinesSync?(path: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		this.#sync("writeLinesSync", path, Array.from(lines), options);
	}
	updateSessionTitle(path: string, update: SessionTitleUpdate): Promise<void> {
		return this.#async("updateSessionTitle", path, update);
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
	listsNothingSync?(dir: string): boolean {
		return this.#sync("listsNothingSync", dir);
	}
	trackTranscriptDirectories?(): TranscriptDirectorySnapshot | undefined {
		return this.#sync("trackTranscriptDirectories");
	}
	trackTranscriptIndex?(dir: string): ((registeredPaths: ReadonlySet<string>) => boolean) | undefined {
		return this.#sync("trackTranscriptIndex", dir);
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
	readBytesRange?(path: string, start: number, bytes: number): Promise<Uint8Array> {
		return this.#async("readBytesRange", path, start, bytes);
	}
	readChunks?(path: string, ...rest: unknown[]): AsyncIterable<never> {
		return this.#chunks("readChunks", [path, ...rest]);
	}
	readTextRefreshing?(path: string, view?: "stored"): Promise<never> {
		return view === undefined
			? this.#async("readTextRefreshing", path)
			: this.#async("readTextRefreshing", path, view);
	}
	readTextRefreshingCapped?(path: string, ...rest: unknown[]): Promise<never> {
		return this.#async("readTextRefreshingCapped", path, ...rest);
	}
	readChunksRefreshing?(path: string, ...rest: unknown[]): AsyncIterable<never> {
		return this.#chunks("readChunksRefreshing", [path, ...rest]);
	}
	async scanLines?(path: string, visit: (line: string) => boolean): Promise<void> {
		// As `IndexedSessionStorage.scanLines`: each line decodes on its own; only the first drops a byte order mark.
		const rest = new TextDecoder("utf-8", { ignoreBOM: true });
		let decoder = new TextDecoder();
		const lines = new ConcatSink();
		for await (const chunk of this.#chunks("readChunks", [path, 0]) as AsyncIterable<Uint8Array>) {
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
	writeLinesAtomic?(path: string, lines: Iterable<string>, options?: WriteTextAtomicOptions): Promise<void> {
		return this.#guarded("writeLinesAtomic", path, Array.from(lines), options);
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
	deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		return this.#async("deleteSessionWithArtifacts", sessionPath);
	}
	claimSession?(sessionId: string, sessionPath: string, options?: SessionClaimOptions): (() => void) | null {
		const release = this.#sync<(() => void) | null>("claimSession", sessionId, sessionPath, options);
		return release && this.#release(release);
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
	retargetWriterClaim?(sessionId: string, sessionPath: string): void {
		this.#sync("retargetWriterClaim", sessionId, sessionPath);
	}
	releaseHeldClaims?(): Promise<void> {
		return this.#async("releaseHeldClaims");
	}
	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		return this.#sync("openWriter", path, options);
	}
	drain(path?: string): Promise<void> {
		return this.#async("drain", path);
	}
	/**
	 * The store's session scan, where the opened store has one (a close waits on it for its own sessions, not for
	 * the whole store). `files`, `giveUp` and `skip` are callbacks, which cannot cross:
	 * - the thread gets the list `files` returns now;
	 * - `giveUp` crosses as a shared word this client sets once the callback answers true, which it asks every
	 *   {@link DRAIN_SESSIONS_GIVE_UP_POLL_MS} (the store's scan reads the word as it would read `giveUp`);
	 * - `skip` crosses as its answers ({@link StorageScanSkip}): for each path it can know now (the files and every
	 *   path with a write queued), and, for any other path, its answer for a key no store holds. That is exact for a
	 *   predicate that answers alike every path it was not built from, as a close's are (a left file, or anything
	 *   but one).
	 * A failure the scan reports keeps the mark that says the scan finished ({@link reviveScanReported}).
	 */
	async drainSessions?(
		files: () => readonly string[],
		options?: { boundMs?: number; giveUp?: () => boolean; skip?: (path: string) => boolean },
	): Promise<readonly string[]> {
		const giveUp = options?.giveUp;
		const word = giveUp ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
		const look = (): void => {
			if (word && giveUp?.()) Atomics.store(word, 0, 1);
		};
		look();
		const poll = word ? setInterval(look, DRAIN_SESSIONS_GIVE_UP_POLL_MS) : undefined;
		poll?.unref?.();
		const sent = [...files()];
		try {
			return await this.#async<readonly string[]>("drainSessions", sent, {
				boundMs: options?.boundMs,
				giveUp: word ? { word } : undefined,
				skip: options?.skip ? this.#skipAnswers(options.skip, sent) : undefined,
			});
		} catch (error) {
			throw reviveScanReported(error);
		} finally {
			clearInterval(poll);
		}
	}
	/** `skip`'s answers for the paths this client can know now, and for any other ({@link drainSessions}). */
	#skipAnswers(skip: (path: string) => boolean, files: readonly string[]): StorageScanSkip {
		const known = new Set([...files, ...(this.pendingWritePaths?.() ?? [])]);
		const paths: string[] = [];
		const keep: string[] = [];
		for (const path of known) (skip(path) ? paths : keep).push(path);
		return { paths, keep, other: skip(SCAN_SKIP_PROBE_KEY) };
	}
	pendingWritePaths?(): readonly string[] {
		return this.#sync("pendingWritePaths");
	}
	refusedWritePaths?(): readonly string[] {
		return this.#sync("refusedWritePaths");
	}
	refusedWrites?(): readonly SessionWriteRefusal[] {
		return this.#sync("refusedWrites");
	}
	/**
	 * The path the store recorded `error` under, as the thread sent it with the error ({@link carriedRefusalPath}):
	 * the store keys its answer by the error object, and only a copy reaches this client. The thread asked the store
	 * with the path of the drain that rejected with this copy, so `drained` names that same path for a caller that
	 * reads the error it caught. `undefined` for an error that crossed without one (the store never recorded it, or
	 * it was frozen and took no field).
	 */
	refusalPath?(error: unknown, _drained?: string): string | undefined {
		return carriedRefusalPath(error);
	}
	waitForAppendAdmission?(signal?: AbortSignal): Promise<void> | undefined {
		if (!this.#link.callSync("admissionPending")) return undefined;
		return this.#async("waitForAppendAdmission", signal);
	}
	readSpend?(paths: readonly string[]): Promise<Map<string, number | undefined>> {
		return this.#async("readSpend", paths);
	}
}
