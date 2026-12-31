/**
 * Messages and RPC tables between the session storage thread (`./storage-thread-entry`) and its clients (main's
 * `./remote-session-storage` client, and one per subagent worker).
 *
 * One storage thread owns the process's one PostgreSQL or MySQL/MariaDB session store: its pool, its claims and
 * lease heartbeat, its index and its per-path write order. Every thread that uses sessions is a client over a
 * `MessageChannel` of its own ({@link StorageClientEnds}), so a worker's storage traffic never passes through main's
 * event loop. A client's synchronous `SessionStorage` calls block on the storage thread (never on main), which
 * answers them from the store's in-memory index. The storage thread never calls a client synchronously, so no wait
 * can deadlock: a callback a caller passes (a claim's `onLost`, a write's `onPublished`) reaches it as an
 * asynchronous call.
 */
import type { RpcMethod } from "../thread/rpc";
import type { SessionStorage } from "./session-storage";
import type { ThreadErrorCopy } from "./storage-thread-errors";
import type { SpoolEntry, SpoolOutcome } from "./storage-thread-spool";

/** What the storage thread needs to open the one store: `resolveSessionStorage`'s inputs (`./session-storage-config`). */
export interface StorageThreadOpenOptions {
	/** The connection string. It never leaves the process: the thread opens its own `Bun.SQL` client from it. */
	readonly dsn: string;
	readonly poolMax: number;
	readonly idleTimeoutSeconds: number;
	readonly createTable: boolean;
	/** `omp --no-session`: open the database on the store's first use (`SqlSessionStorage.createOnFirstUse`). */
	readonly openOnFirstUse: boolean;
	/** The variable or setting that named the connection-string file, for the refusal a failed open is reported with. */
	readonly source: string;
	/** The path of that file (never the connection string), for the same refusal. */
	readonly dsnFile: string;
}

/**
 * One client's ends of its storage link: frames go both ways on `framePort`; the storage thread posts sync replies
 * to `replyPort` and bumps `counter` (index 0) after each; `death` (shared by every client) reads non-zero once the
 * storage thread is dead.
 */
export interface StorageClientEnds {
	readonly framePort: MessagePort;
	readonly replyPort: MessagePort;
	readonly counter: SharedArrayBuffer;
	readonly death: SharedArrayBuffer;
	/** A label for logs, e.g. `main` or `w3`. */
	readonly client: string;
}

/** The storage thread's ends of one client's link (see {@link StorageClientEnds}). */
export interface StorageServerEnds {
	readonly type: "session-storage-client";
	readonly client: string;
	readonly framePort: MessagePort;
	readonly replyPort: MessagePort;
	readonly counter: SharedArrayBuffer;
}

/** Raw first message main posts to the storage thread. */
export interface StorageThreadInit {
	readonly type: "session-storage-init";
	readonly options: StorageThreadOpenOptions;
	/** Set non-zero by the storage thread on its own fatal error path, and by main when it finds the thread dead. */
	readonly death: SharedArrayBuffer;
}

/** The optional `SessionStorage` members the opened store has, and its flags; a client mirrors exactly these. */
export interface StorageCapabilities {
	readonly methods: readonly string[];
	readonly defersSyncPublish: boolean;
	readonly idLookupFallback: SessionStorage["idLookupFallback"];
	/**
	 * {@link SessionStorage.comparesTags}: the store reads revisions and keeps pins, so a client offers them too. Absent
	 * reads as `false`.
	 */
	readonly comparesTags?: boolean;
	readonly blobTier: boolean;
	readonly blobTierMethods: readonly string[];
}

/** Raw message the storage thread posts once the store is open (or failed to open). */
export type StorageThreadReady =
	| { readonly type: "session-storage-ready"; readonly capabilities: StorageCapabilities }
	| { readonly type: "session-storage-failed"; readonly error: ThreadErrorCopy };

/** Raw message main posts to tell the storage thread a client is gone (its worker ended). */
export interface StorageClientClosed {
	readonly type: "session-storage-client-closed";
	readonly client: string;
}

/**
 * A commit guard on the wire: the storage thread reads `word[0] === 1` at each publication fence of an atomic write.
 * The client sets it to 0 once the caller's guard answers false (see `RemoteSessionStorage`).
 */
export interface StorageGuardWord {
	readonly word: Int32Array;
}

/**
 * A pin owner on the wire ({@link SessionWriteOwner.pinOwner}, the `owner` of {@link SessionStorage.pinRevision}): the
 * client's number for the object, which never crosses the port itself (a `SessionManager` is no structured data). The
 * storage thread maps each client's number back to one object of its own, so the store keys that owner's pins by one
 * identity, as it keys a direct caller's.
 */
export interface StorageOwnerToken {
	readonly ownerToken: number;
}

/** Whether `value` is a {@link StorageOwnerToken}. */
export function isStorageOwnerToken(value: unknown): value is StorageOwnerToken {
	return (
		typeof value === "object" &&
		value !== null &&
		Object.keys(value).length === 1 &&
		typeof (value as { ownerToken?: unknown }).ownerToken === "number"
	);
}

/**
 * What the exit coordinator's remote step did: whether the store drained and released its claims within the bound,
 * how the adoption of each closed client's spooled entries ended (`heldPaths`: the paths still refused at exit), and
 * each write refusal the exit drain took, with the key the store recorded it under (`refused`; `path` is
 * `undefined` for a refusal the store kept no key for). The drain takes a refusal out of the store's record, so one
 * it took and did not return here would be reported to nobody.
 */
export interface StorageExitOutcome {
	readonly drained: boolean;
	readonly released: boolean;
	readonly spool: Readonly<Record<SpoolOutcome, number>> & { readonly heldPaths: readonly string[] };
	readonly refused: readonly { readonly path: string | undefined; readonly message: string }[];
}

/** What the storage thread serves to each client. */
export type StorageServerApi = {
	/** Run `method` of the store with `args` (sync or async, as the client called it). */
	op: RpcMethod<[method: string, args: unknown[]], unknown>;
	/** `waitForAppendAdmission`'s synchronous half: whether a wait is pending now. */
	admissionPending: RpcMethod<[], boolean>;
	/**
	 * Main's exit coordinator (R-exit): adopt every other client's spooled entries, drain the store and release every
	 * claim it holds, within `boundMs` each.
	 */
	drainAndRelease: RpcMethod<[boundMs: number], StorageExitOutcome>;
	/**
	 * A worker client's entries, before they count as made (`./storage-thread-spool`). Answers whether the thread
	 * kept them: `false` when the path's session is being dropped, and the entries belong to no stored session.
	 */
	spoolAccept: RpcMethod<
		[path: string, entries: readonly SpoolEntry[], prefix: string | undefined, materialize: boolean],
		boolean
	>;
	/** `SessionCoordination.put`: set (or with `undefined` delete) `key` of `table` for this client. */
	coordPut: RpcMethod<[table: string, key: string, value: unknown], void>;
	/** `SessionCoordination.get`. */
	coordGet: RpcMethod<[table: string, key: string], unknown>;
	/** `SessionCoordination.whenClear`. */
	coordWhenClear: RpcMethod<[table: string, key: string], void>;
	/** Deliver `topic` with `payload` to every other client (as `coordEvent`). */
	coordPublish: RpcMethod<[topic: string, payload: unknown], void>;
	/** Liveness probe; served synchronously, so a thread that serves any frame answers it. */
	ping: RpcMethod<[nonce: number], number>;
	/** The store's blob tier, as an exported object ({@link STORAGE_BLOB_TIER_KIND}), or `undefined`. */
	blobTier: RpcMethod<[], unknown>;
};

/** What clients serve: the coordination events other clients publish; callbacks cross as remote functions. */
export type StorageClientApi = {
	coordEvent: RpcMethod<[topic: string, payload: unknown], void>;
};

/** The blob tier's optional members, which the client mirrors as the opened store has them. */
export const BLOB_TIER_OPTIONAL_METHODS = [
	"referencesComplete",
	"markReferencesComplete",
	"backfillReferences",
	"referenced",
	"referenceRoots",
	"blobParts",
] as const;

/** Exported object kinds on a storage link. */
export const STORAGE_WRITER_KIND = "session-storage.writer";
export const STORAGE_SNAPSHOT_KIND = "session-storage.snapshot";
export const STORAGE_ITERATOR_KIND = "session-storage.iterator";
export const STORAGE_BLOB_TIER_KIND = "session-storage.blob-tier";

export type StorageWriterProtocol = {
	appendSync: RpcMethod<[line: string], void>;
	append: RpcMethod<[line: string], void>;
	flush: RpcMethod<[], void>;
	flushSync: RpcMethod<[], void>;
	isOpen: RpcMethod<[], boolean>;
	removedWithDirectory: RpcMethod<[], boolean>;
	close: RpcMethod<[], void>;
	getError: RpcMethod<[], Error | undefined>;
};

export type StorageSnapshotProtocol = {
	observe: RpcMethod<[dir: string], void>;
	invalidate: RpcMethod<[], void>;
	isCurrent: RpcMethod<[], boolean>;
};

export type StorageIteratorProtocol = {
	next: RpcMethod<[], { done: boolean; value?: unknown }>;
	return: RpcMethod<[], void>;
};

export type StorageBlobTierProtocol = {
	store: RpcMethod<[hash: string, data: Uint8Array, mimeType: string | undefined], void>;
	call: RpcMethod<[method: string, args: unknown[]], unknown>;
};

/** Every synchronous member of `SessionStorage` a client sends with `callSync`. */
export const STORAGE_SYNC_METHODS: ReadonlySet<string> = new Set([
	"ensureDirSync",
	"existsSync",
	"existsConfirmedSync",
	"writeTextSync",
	"writeLinesSync",
	"statSync",
	"listFilesSync",
	"listDirsSync",
	"listsNothingSync",
	"isLoaded",
	"holdPath",
	"releasePath",
	// Their owner crosses as a {@link StorageOwnerToken}.
	"pinRevision",
	"unpinRevision",
	"holdsPin",
	"listPrefixSync",
	"listUnderSync",
	"listAllSync",
	"readTextSync",
	"readTextRangeSync",
	"updateSessionOwner",
	"sessionClaimLost",
	"boundLeaseWait",
	"isSessionOwnedElsewhere",
	"retargetWriterClaim",
]);

/** Every asynchronous member a client forwards with `call` as is. */
export const STORAGE_ASYNC_METHODS: ReadonlySet<string> = new Set([
	"confirmWrites",
	"updateSessionTitle",
	"readStoredSize",
	"refresh",
	"load",
	"findPathsById",
	"findPathsNamedFor",
	"findPathsByIdPrefix",
	"refreshAndFindPathsById",
	"exists",
	"readText",
	"readTextSlices",
	"readStoredSlices",
	"readTextHeads",
	"readStoredHeads",
	"readTextFrom",
	"readTextRefreshing",
	"writeText",
	"rename",
	"renameNoReplace",
	"unlink",
	"deleteSessionWithArtifacts",
	"sessionClaimHolder",
	"releaseHeldClaims",
	"drain",
	"readStoredRevision",
]);

/** Members the client implements itself or through a dedicated wire shape (see `RemoteSessionStorage`). */
export const STORAGE_SPECIAL_METHODS: ReadonlySet<string> = new Set([
	"writeTextAtomic",
	"writeLinesAtomic",
	"openWriter",
	"claimSession",
	"acquireSessionClaim",
	"trackTranscriptDirectories",
	"trackTranscriptIndex",
	"readChunks",
	"scanLines",
	"waitForAppendAdmission",
	// Its `files` is a callback: the client sends the list it returns.
	"drainSessions",
	// The store keys its answer by the error object, which never reaches a client: the thread sends the answer with
	// the error ({@link carryRefusalPath}), and the client reads it back ({@link carriedRefusalPath}).
	"refusalPath",
	// It names a refusal the store made: only a copy reaches a client, so the refusal crosses as the number the thread
	// sent with it ({@link carriedRefusalId}).
	"dropRecoveredRefusal",
]);

/**
 * Members no client of the thread offers, whatever the store has: each takes a callback the store calls
 * synchronously, which the storage thread cannot call back into a client (it never calls a client synchronously).
 * The SQL store implements neither; a store that did would make {@link assertStorageServable} refuse it.
 */
export const STORAGE_UNSERVED_METHODS: ReadonlySet<string> = new Set([
	"withSessionFileLockSync",
	"deleteSessionWithArtifactsIf",
]);

/** Every member a client may mirror, in the order the capabilities list them. */
export const STORAGE_MIRRORED_METHODS: readonly string[] = [
	...STORAGE_SYNC_METHODS,
	...STORAGE_ASYNC_METHODS,
	...STORAGE_SPECIAL_METHODS,
];

/** The hidden field that carries a store's {@link SessionStorage.refusalPath} answer for an error across the port. */
const REFUSAL_PATH_FIELD = "sessionRefusalPath";

/**
 * On the storage thread: `error`, which a call of `store` rejected or threw, with the key the store recorded it under
 * (`refusalPath`, asked with `drained`, the path of the drain call that reported it) in a hidden field that crosses
 * the port. Two drains can reject with one error object, and their answers can differ (an error recorded under
 * several keys names the drained one): an answer other than the one the error already carries goes on a copy of
 * it, so each crossing carries its own. An error that takes no field (a frozen one) crosses without it, and the
 * client answers `undefined` for it, as a store that kept no record does.
 */
export function carryRefusalPath(store: SessionStorage, error: unknown, drained?: string): unknown {
	if (!(error instanceof Error) || typeof store.refusalPath !== "function") return error;
	const path = store.refusalPath(error, drained);
	if (path === undefined) return error;
	const carried: unknown = Reflect.get(error, REFUSAL_PATH_FIELD);
	const target: Error =
		carried === undefined || carried === path
			? error
			: Object.create(Object.getPrototypeOf(error), Object.getOwnPropertyDescriptors(error));
	try {
		Object.defineProperty(target, REFUSAL_PATH_FIELD, {
			value: path,
			enumerable: false,
			configurable: true,
			writable: true,
		});
	} catch {
		// A frozen or sealed error takes no field: it crosses without the key.
	}
	return target;
}

/** On a client: the key the store recorded `error` under, as the thread sent it with the error. */
export function carriedRefusalPath(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	const path: unknown = Reflect.get(error, REFUSAL_PATH_FIELD);
	return typeof path === "string" ? path : undefined;
}

/** The hidden field that carries the thread's number for a pinned refusal across the port. */
const REFUSAL_ID_FIELD = "sessionRefusalId";

/**
 * On the storage thread: give `error`, a pinned refusal ({@link SessionWriteConflictError.pinned}) on its way to a
 * client, the number `id` in a hidden field that crosses the port with it, so the client's copy names the refusal
 * the store recorded ({@link SessionStorage.dropRecoveredRefusal}). Answers whether the field is set: a frozen error
 * takes none.
 */
export function carryRefusalId(error: Error, id: number): boolean {
	try {
		Object.defineProperty(error, REFUSAL_ID_FIELD, {
			value: id,
			enumerable: false,
			configurable: true,
			writable: true,
		});
		return true;
	} catch {
		return false;
	}
}

/** The thread's number for the pinned refusal `error` is a copy of, as it crossed; `undefined` for any other error. */
export function carriedRefusalId(error: unknown): number | undefined {
	if (!(error instanceof Error)) return undefined;
	const id: unknown = Reflect.get(error, REFUSAL_ID_FIELD);
	return typeof id === "number" ? id : undefined;
}
