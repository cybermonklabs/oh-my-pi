/**
 * Messages and RPC tables between the session storage thread (`./storage-thread-entry`) and its clients (main's
 * `./remote-session-storage` client, and one per subagent worker).
 *
 * One storage thread owns the process's one SQL session store (PostgreSQL or MySQL/MariaDB): its pool, its claims
 * and heartbeat, its index and its per-path write order. Every thread that uses sessions is a client over a direct
 * `MessageChannel` of its own ({@link StorageClientEnds}): a worker's traffic never passes through main's event
 * loop. A client's synchronous `SessionStorage` calls block on the storage thread (never on main), which answers
 * them from the store's in-memory index; the storage thread never calls a client synchronously, so no wait can
 * deadlock.
 */
import type { RpcMethod } from "../thread/rpc";
import type { SessionSpoolReceipt, SessionStorage } from "./session-storage";
import type { SessionStoreWaitPending } from "./session-store-wait";
import type { ThreadErrorCopy } from "./storage-thread-errors";
import type { SpoolEntry, SpoolOutcome } from "./storage-thread-spool";

/** What the storage thread needs to open the one store: `resolveSessionStorage`'s inputs (see `./session-storage-config`). */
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
	/** Set non-zero (and every client's counter bumped) by the storage thread on its own fatal error path. */
	readonly death: SharedArrayBuffer;
}

/** The optional `SessionStorage` members the opened store has, and its flags; a client mirrors exactly these. */
export interface StorageCapabilities {
	readonly methods: readonly string[];
	readonly defersSyncPublish: boolean;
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
 * A commit guard on the wire: the storage thread reads `word[0] === 1` at each publication fence of an atomic
 * write. The client sets it to 0 once the caller's guard answers false (see `RemoteSessionStorage`).
 */
export interface StorageGuardWord {
	readonly word: Int32Array;
}

/** What the storage thread serves to each client. */
export type StorageServerApi = {
	/**
	 * Run `method` of the store with `args` (sync or async, as the client called it). `wait` is the key of the client's
	 * wait the call was sent in, which owns the timer: the thread names each phase it runs for the call to that wait
	 * ({@link StorageClientApi.waitPhase}) and starts no timer of its own for it.
	 */
	op: RpcMethod<[method: string, args: unknown[], wait?: number], unknown>;
	/** `waitForAppendAdmission`'s synchronous half: whether a wait is pending now. */
	admissionPending: RpcMethod<[], boolean>;
	/**
	 * Main's exit coordinator (R-exit): adopt every other client's spooled entries, drain the store and release every
	 * claim it holds, within `boundMs` each. `wait` as for {@link op}: main's exit wait owns the timer.
	 */
	drainAndRelease: RpcMethod<[boundMs: number, wait?: number], StorageExitOutcome>;
	/**
	 * A worker client's manager made `entries` on `path`: the thread spools them before the call returns, or, for a
	 * session that was dropped, spools none and names each one it canceled.
	 */
	spoolAccept: RpcMethod<
		[path: string, entries: readonly SpoolEntry[], prefix: string | undefined, materialize: boolean],
		SessionSpoolReceipt
	>;
	/**
	 * The client said the line of its wait `wait` and read the work pending from what the thread sent before: send
	 * what each open phase of the call reads now ({@link StorageClientApi.waitPhasePending}), for its next line. A
	 * notification: the client never waits for it.
	 */
	waitRefresh: RpcMethod<[wait: number], void>;
	/** Liveness probe. */
	ping: RpcMethod<[nonce: number], number>;
	/** The store's blob tier, as an exported object ({@link STORAGE_BLOB_TIER_KIND}), or `undefined`. */
	blobTier: RpcMethod<[], unknown>;
	/**
	 * Review fix 5, coordination the managers of one process share although they live in several realms (main and
	 * each subagent worker): set `key` of `table` to `value` for this client (`undefined` deletes it). A notification,
	 * so it keeps its place among this client's other frames.
	 */
	coordPut: RpcMethod<[table: string, key: string, value: unknown], void>;
	/** The value any client set for `key` of `table`, or `undefined`. */
	coordGet: RpcMethod<[table: string, key: string], unknown>;
	/** Resolves once no client holds `key` of `table` (deleted, or its client is gone). */
	coordWhenClear: RpcMethod<[table: string, key: string], void>;
	/** Deliver `topic` with `payload` to every other client (as `coordEvent`). */
	coordPublish: RpcMethod<[topic: string, payload: unknown], void>;
};

/**
 * What the exit coordinator's remote step did: whether the store drained and released its claims within the bound,
 * and how the adoption of dead clients' spooled entries ended, by outcome, with the paths still held at the bound.
 */
export interface StorageExitOutcome {
	readonly drained: boolean;
	readonly released: boolean;
	readonly spool: Readonly<Record<SpoolOutcome, number>> & { readonly heldPaths: readonly string[] };
}

/**
 * A phase the storage thread runs for a client's wait, as it crosses: what the phase's step says, whether it reads
 * the work pending (`reads`), and what it read when the phase began (`undefined`: it could not be read).
 */
export interface StorageWaitPhase {
	readonly wait: string;
	readonly session?: string;
	readonly path?: string;
	readonly reads: boolean;
	readonly pending?: SessionStoreWaitPending;
}

/** What clients serve: the coordination events other clients publish (review fix 5); callbacks cross as remote functions. */
export type StorageClientApi = {
	coordEvent: RpcMethod<[topic: string, payload: unknown], void>;
	/** Phase `phase` of the call sent in wait `wait` began on the thread (a notification, in order with the reply). */
	waitPhase: RpcMethod<[wait: number, phase: number, step: StorageWaitPhase], void>;
	/** That phase ended. */
	waitPhaseEnd: RpcMethod<[wait: number, phase: number], void>;
	/** What that phase reads pending now (`undefined`: it could not be read), for the wait's next line. */
	waitPhasePending: RpcMethod<[wait: number, phase: number, pending: SessionStoreWaitPending | undefined], void>;
};

/** Exported object kinds on a storage link. */
export const STORAGE_WRITER_KIND = "session-storage.writer";
export const STORAGE_SNAPSHOT_KIND = "session-storage.snapshot";
export const STORAGE_ITERATOR_KIND = "session-storage.iterator";
export const STORAGE_BLOB_TIER_KIND = "session-storage.blob-tier";

export type StorageWriterProtocol = {
	appendSync: RpcMethod<[line: string, spend: unknown], void>;
	append: RpcMethod<[line: string, spend: unknown], void>;
	/** `wait` as for {@link StorageServerApi.op}: the flush's phases go to the client's wait. */
	flush: RpcMethod<[wait?: number], void>;
	flushSync: RpcMethod<[], void>;
	isOpen: RpcMethod<[], boolean>;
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
	"presenceSync",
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
	"listPrefixSync",
	"listUnderSync",
	"listAllSync",
	"readTextSync",
	"readTextRangeSync",
	"sessionClaimLost",
	"retargetWriterClaim",
	// Read-only views of the queued writes and the unreported refusals, where the store has them.
	"pendingWritePaths",
	"refusedWritePaths",
	"refusedWrites",
]);

/** Every asynchronous member a client forwards with `call` as is. */
export const STORAGE_ASYNC_METHODS: ReadonlySet<string> = new Set([
	"confirmWrites",
	"updateSessionTitle",
	"readStoredSize",
	"refresh",
	"load",
	"findPathsById",
	"findPathsByIdPrefix",
	"refreshAndFindPathsById",
	"exists",
	"readText",
	"readTextSlices",
	"readStoredSlices",
	"readTextHeads",
	"readStoredHeads",
	"readTextFrom",
	"readBytesRange",
	"readTextRefreshing",
	"readTextRefreshingCapped",
	"writeText",
	"rename",
	"renameNoReplace",
	"unlink",
	"deleteSessionWithArtifacts",
	"sessionClaimHolder",
	"releaseHeldClaims",
	"drain",
	"readSpend",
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
	"readChunksRefreshing",
	"scanLines",
	"waitForAppendAdmission",
	// Its `files` and `giveUp` are callbacks: the client sends the list `files` returns and reads `giveUp` itself.
	"drainSessions",
	// Asked of an error, which crosses as a copy no store recorded: the thread sends the store's answer with the
	// error ({@link carryRefusalPath}) and the client reads it there.
	"refusalPath",
]);

/**
 * The mark a store's session scan (`drainSessions`) sets on a failure it reports once the paths it waited for were
 * quiet (`markSessionScanReported`, beside the store's scan): a close reads it to know the scan finished. It is a
 * symbol, and the copy of an error that crosses a port keeps only fields named by strings, so the thread moves the
 * mark into {@link SESSION_SCAN_REPORTED_FIELD} ({@link carryScanReported}) and the client sets it again
 * ({@link reviveScanReported}).
 */
const SESSION_SCAN_REPORTED = Symbol.for("omp.session.scanReported");
/** The field that carries {@link SESSION_SCAN_REPORTED} across the port, hidden as the error's own fields are. */
const SESSION_SCAN_REPORTED_FIELD = "sessionScanReported";

/** On the storage thread: a session scan's failure, with its mark in a field that crosses the port. */
export function carryScanReported<T>(error: T): T {
	if (error !== null && typeof error === "object" && Reflect.get(error, SESSION_SCAN_REPORTED) === true) {
		Object.defineProperty(error, SESSION_SCAN_REPORTED_FIELD, {
			value: true,
			enumerable: false,
			configurable: true,
			writable: true,
		});
	}
	return error;
}

/** On a client: a session scan's failure as the thread sent it, marked again as the store marked it. */
export function reviveScanReported<T>(error: T): T {
	if (error !== null && typeof error === "object" && Reflect.get(error, SESSION_SCAN_REPORTED_FIELD) === true) {
		Reflect.set(error, SESSION_SCAN_REPORTED, true);
	}
	return error;
}

/** The field that carries a store's {@link SessionStorage.refusalPath} answer for an error across the port. */
const REFUSAL_PATH_FIELD = "sessionRefusalPath";

/**
 * On the storage thread: `error`, which a call of `store` rejected or threw, with the path the store recorded it
 * under (`refusalPath`, asked with `drained`, the path of the drain call that reported it) in a hidden field that
 * crosses the port, so the client can answer `refusalPath` for its copy. The store keys its answer by the error
 * object, which never reaches the client. The answer can differ from one drain to another (an error recorded under
 * several paths names the drained one), and two drains can reject with one error object before the link encodes
 * either: an answer other than the one the error already carries goes on a copy of it, so each crossing carries its
 * own. An error that takes no field (a frozen one) crosses without it, and the client answers `undefined` for it, as
 * a store that keeps no record does.
 */
export function carryRefusalPath<T>(store: SessionStorage, error: T, drained?: string): T {
	if (error === null || typeof error !== "object" || typeof store.refusalPath !== "function") return error;
	const path = store.refusalPath(error, drained);
	if (path === undefined) return error;
	const carried: unknown = Reflect.get(error, REFUSAL_PATH_FIELD);
	const target: T =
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
		// A frozen or sealed error takes no field: it crosses without the path.
	}
	return target;
}

/** On a client: the path the store recorded `error` under, as the thread sent it with the error. */
export function carriedRefusalPath(error: unknown): string | undefined {
	if (error === null || typeof error !== "object") return undefined;
	const path = Reflect.get(error, REFUSAL_PATH_FIELD);
	return typeof path === "string" ? path : undefined;
}

/** Members a client never offers: the SQL store does not implement them, and their callbacks cannot cross. */
export const STORAGE_ABSENT_METHODS: ReadonlySet<string> = new Set([
	"withSessionFileLockSync",
	"deleteSessionWithArtifactsIf",
]);

/**
 * A session scan's `skip` as it crosses the port (`RemoteSessionStorage.drainSessions`): its answer for each path
 * the client knew when it sent the scan, true in `paths` and false in `keep`, and `other`, its answer for every
 * other path.
 */
export interface StorageScanSkip {
	readonly paths: readonly string[];
	readonly keep: readonly string[];
	readonly other: boolean;
}

/** The key a client asks a scan's `skip` about for {@link StorageScanSkip.other}: no store holds a key with a NUL. */
export const SCAN_SKIP_PROBE_KEY = "\u0000omp-scan-skip-probe";

/** {@link StorageScanSkip} as the predicate the store's scan calls, on the storage thread. */
export function scanSkip(answers: StorageScanSkip): (path: string) => boolean {
	const paths = new Set(answers.paths);
	const keep = new Set(answers.keep);
	return path => (paths.has(path) ? true : keep.has(path) ? false : answers.other);
}
