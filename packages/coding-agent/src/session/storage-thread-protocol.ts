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
import type { SessionCoordinationValue, SessionStorage } from "./session-storage";
import type { ThreadErrorCopy } from "./storage-thread-errors";
import type { SpoolEntry, SpoolOutcome } from "./storage-thread-spool";

/** What the storage thread needs to open the one store: `resolveSessionStorage`'s inputs (`./session-storage-config`). */
export interface StorageThreadOpenOptions {
	/**
	 * The connection string. It never leaves the process: the thread opens its own client from it, postgres.js for
	 * PostgreSQL and `Bun.SQL` for MySQL/MariaDB, as `./session-storage-config` does.
	 */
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
	/** `OMP_SESSION_SQL_LEASE_HOLDER`'s holder, already checked; unset, the store makes a random one. */
	readonly holder?: string;
	/**
	 * How long a failed drop reads what it left before it reports the outcome unknown (`SessionDropUnresolvedError`);
	 * 30 s when unset. The exit's bound caps it once the exit began.
	 */
	readonly dropDeadlineMs?: number;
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
	/** The store's `sharedWithoutLease`: a store shared by other processes that takes no ownership lease. */
	readonly sharedWithoutLease: boolean;
	readonly idLookupFallback: SessionStorage["idLookupFallback"];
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
	 * A worker's manager attaches to the transcript of `session` at `path` (`SessionStorage.attachWriter`): bound to
	 * the one installed there (`create: false`, a verified open), or reserving the one it makes there (`create: true`,
	 * a lazy create). Answers the handle's id, which only this client's calls can name.
	 */
	spoolAttach: RpcMethod<[path: string, session: string, create: boolean], string>;
	/** The manager left the handle's transcript (a notification): the handle keeps nothing more. */
	spoolDetach: RpcMethod<[handle: string], void>;
	/**
	 * A worker client's entries, made by the manager of `handle`, before they count as made
	 * (`./storage-thread-spool`). Answers whether the thread kept them: `false` for a handle it does not hold, a
	 * transcript a plain unlink removed or another replaced, or a path being dropped, and `"deleted"` for a transcript
	 * a session delete the store confirmed removed (the client tells its managers, `onSessionDeleted`); the entries then
	 * belong to no stored session. Throws `StaleWriterError` for a handle whose binding ended (`SpoolWriter.current`).
	 */
	spoolAccept: RpcMethod<
		[handle: string, path: string, entries: readonly SpoolEntry[], prefix: string | undefined, materialize: boolean],
		boolean | "deleted"
	>;
	/** `SessionCoordination.put`: set (or with `undefined` delete) `key` of `table` for this client. */
	coordPut: RpcMethod<[table: string, key: string, value: SessionCoordinationValue], void>;
	/** `SessionCoordination.get`. */
	coordGet: RpcMethod<[table: string, key: string], SessionCoordinationValue>;
	/** `SessionCoordination.whenClear`. */
	coordWhenClear: RpcMethod<[table: string, key: string], void>;
	/** Deliver `topic` with `payload` to every other client (as `coordEvent`). */
	coordPublish: RpcMethod<[topic: string, payload: SessionCoordinationValue], void>;
	/** Liveness probe; served synchronously, so a thread that serves any frame answers it. */
	ping: RpcMethod<[nonce: number], number>;
	/** The store's blob tier, as an exported object ({@link STORAGE_BLOB_TIER_KIND}), or `undefined`. */
	blobTier: RpcMethod<[], unknown>;
};

/**
 * What clients serve: the coordination events other clients publish, and the keys a session delete the store
 * confirmed removed (`sessionDeleted`, to each client whose managers hold no writer handle); callbacks cross as remote
 * functions.
 */
export type StorageClientApi = {
	coordEvent: RpcMethod<[topic: string, payload: SessionCoordinationValue], void>;
	sessionDeleted: RpcMethod<[removed: readonly string[]], void>;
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
const SYNC_METHODS = [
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
] as const;
export const STORAGE_SYNC_METHODS: ReadonlySet<string> = new Set<string>(SYNC_METHODS);

/** Every asynchronous member a client forwards with `call` as is. */
const ASYNC_METHODS = [
	"confirmWrites",
	"updateSessionTitle",
	"readStoredSize",
	"refresh",
	"refreshChanged",
	"load",
	"findPathsById",
	"findPathsNamedFor",
	"findTitles",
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
	"drainQueued",
] as const;
export const STORAGE_ASYNC_METHODS: ReadonlySet<string> = new Set<string>(ASYNC_METHODS);

/** Members the client implements itself or through a dedicated wire shape (see `RemoteSessionStorage`). */
const SPECIAL_METHODS = [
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
] as const;
export const STORAGE_SPECIAL_METHODS: ReadonlySet<string> = new Set<string>(SPECIAL_METHODS);

/**
 * Members no client of the thread offers, whatever the store has: each takes a callback the store calls
 * synchronously, which the storage thread cannot call back into a client (it never calls a client synchronously).
 * The SQL store implements neither; a store that did would make {@link assertStorageServable} refuse it.
 */
const UNSERVED_METHODS = ["withSessionFileLockSync", "deleteSessionWithArtifactsIf"] as const;
export const STORAGE_UNSERVED_METHODS: ReadonlySet<string> = new Set<string>(UNSERVED_METHODS);

/**
 * Members of `SessionStorage` the client answers without sending the member's name to the thread, each on purpose:
 * - `blobTier`: an object of its own kind on the link ({@link STORAGE_BLOB_TIER_KIND}), asked for once at the start.
 * - `defersSyncPublish`, `idLookupFallback`, `sharedWithoutLease`: fields of the opened store, read once from its
 *   capabilities.
 * - `coordination`: the table the thread shares between its clients, reached by the link's own calls (`coordPut`,
 *   `coordGet`, `coordWhenClear`, `coordPublish`).
 * - `attachWriter`: a worker client's attachment of a manager to its transcript, by the link's own `spoolAttach`;
 *   the handle it answers sends the manager's entries by `spoolAccept` and its leaving by `spoolDetach`.
 * - `commitGuardsChanged`: reads the guards of this client's own callers; the thread reads each guard's word.
 * - `onSessionDeleted`: the listeners the client keeps itself; it calls them on the thread's `sessionDeleted` notice,
 *   and when the thread answers a manager's entries with `"dropped"`.
 */
const CLIENT_LOCAL_MEMBERS = [
	"blobTier",
	"defersSyncPublish",
	"idLookupFallback",
	"sharedWithoutLease",
	"coordination",
	"attachWriter",
	"commitGuardsChanged",
	"onSessionDeleted",
] as const;

/** The members of `SessionStorage` a client offers: each it sends to the thread, and each it answers itself. */
export type StorageClientMember = (
	| typeof SYNC_METHODS
	| typeof ASYNC_METHODS
	| typeof SPECIAL_METHODS
	| typeof CLIENT_LOCAL_MEMBERS
)[number];

/** Every name the lists above hold: the members a client offers, and those no client offers. */
type StorageListedMember = StorageClientMember | (typeof UNSERVED_METHODS)[number];

/** A member of `SessionStorage` no list above names. */
type UnlistedStorageMember = Exclude<keyof SessionStorage, StorageListedMember>;
/** A name a list above holds that is no member of `SessionStorage`. */
type ListedNonMember = Exclude<StorageListedMember, keyof SessionStorage>;

/**
 * `true` when every member of `SessionStorage` is in one list above and each listed name is a member. The fields
 * spell the two types above out: through an alias, an error with two or more names would show the alias's name.
 */
type StorageMembersListed = [UnlistedStorageMember | ListedNonMember] extends [never]
	? true
	: {
			unlisted: Exclude<keyof SessionStorage, StorageListedMember>;
			notMembers: Exclude<StorageListedMember, keyof SessionStorage>;
		};

/**
 * Compile-time guard: every member of `SessionStorage` is in one list above. A client offers only the members the
 * lists name ({@link STORAGE_MIRRORED_METHODS}), and a caller that tests for an optional member it lacks takes its
 * fallback in silence, so a member added to `SessionStorage` and to no list would be lost on the storage thread.
 * Such a member makes this `true` fail `check:types`, with its name in the error (`Type 'boolean' is not assignable
 * to type '{ unlisted: "findTitles"; notMembers: never; }'`). The other half, that the client declares each member it
 * offers, is `REMOTE_MEMBERS_DECLARED` in `./remote-session-storage`.
 */
export const STORAGE_MEMBERS_LISTED: StorageMembersListed = true;

/** Where an asynchronous member names a transcript path in its arguments: an argument's index, or a list's. */
export type StoragePathArgument = number | { readonly list: number };

/**
 * Where each asynchronous member a client sends (each of {@link STORAGE_ASYNC_METHODS}, and each asynchronous one of
 * {@link STORAGE_SPECIAL_METHODS}) names transcript paths in its arguments; `[]` for one that names none. The storage
 * thread holds a call that names a path a takeover of a closed client holds until that takeover ended
 * (`./storage-thread-entry`, `closePeer`). Every asynchronous member has an entry (the module refuses to load
 * otherwise), so a new one must say where its paths are.
 */
export const STORAGE_PATH_ARGUMENTS: Readonly<Record<string, readonly StoragePathArgument[]>> = {
	confirmWrites: [0],
	updateSessionTitle: [0],
	readStoredSize: [0],
	refresh: [],
	refreshChanged: [],
	load: [],
	findPathsById: [],
	findPathsNamedFor: [],
	findTitles: [],
	findPathsByIdPrefix: [],
	refreshAndFindPathsById: [],
	exists: [0],
	readText: [0],
	readTextSlices: [0],
	readStoredSlices: [0],
	readTextHeads: [{ list: 0 }],
	readStoredHeads: [{ list: 0 }],
	readTextFrom: [0],
	readTextRefreshing: [0],
	writeText: [0],
	rename: [0, 1],
	renameNoReplace: [0, 1],
	unlink: [0],
	deleteSessionWithArtifacts: [0],
	sessionClaimHolder: [],
	releaseHeldClaims: [],
	drain: [0],
	drainQueued: [0],
	writeTextAtomic: [0],
	writeLinesAtomic: [0],
	acquireSessionClaim: [1],
	readChunks: [0],
	scanLines: [0],
	waitForAppendAdmission: [],
	drainSessions: [{ list: 0 }],
};

/**
 * The members of {@link STORAGE_SPECIAL_METHODS} no client sends as an asynchronous `op` (it sends each with
 * `callSync`, or answers it itself): none waits on a held path.
 */
const SPECIAL_UNHELD_METHODS: ReadonlySet<string> = new Set([
	"openWriter",
	"claimSession",
	"trackTranscriptDirectories",
	"trackTranscriptIndex",
	// The client answers it from the error the thread sent ({@link carriedRefusalPath}).
	"refusalPath",
]);

for (const name of [...STORAGE_ASYNC_METHODS, ...STORAGE_SPECIAL_METHODS]) {
	if (!Object.hasOwn(STORAGE_PATH_ARGUMENTS, name) && !SPECIAL_UNHELD_METHODS.has(name)) {
		throw new Error(`storage-thread-protocol: ${name} has no entry in STORAGE_PATH_ARGUMENTS`);
	}
}

/** The transcript paths `args` of `method` name; `undefined` for a member with no entry (a synchronous one). */
export function storagePathArguments(method: string, args: readonly unknown[]): string[] | undefined {
	if (!Object.hasOwn(STORAGE_PATH_ARGUMENTS, method)) return undefined;
	const paths: string[] = [];
	for (const position of STORAGE_PATH_ARGUMENTS[method] ?? []) {
		if (typeof position === "number") {
			const arg = args[position];
			if (typeof arg === "string") paths.push(arg);
			continue;
		}
		const list = args[position.list];
		if (Array.isArray(list)) for (const path of list) if (typeof path === "string") paths.push(path);
	}
	return paths;
}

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
