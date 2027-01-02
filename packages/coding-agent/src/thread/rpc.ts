/**
 * Message-port RPC between the main thread and subagent worker threads.
 *
 * One {@link RpcLink} sits on each end of a main↔worker pair. Each side serves
 * the methods of its own {@link RpcApi} table and calls the other side's:
 *
 * - {@link RpcLink.call}: async request/response.
 * - {@link RpcLink.notify}: fire-and-forget; delivery order matches send order.
 * - {@link RpcLink.callSync}: worker → main only. The worker posts the request
 *   on the shared port (so it is ordered after every earlier notification),
 *   parks on a SharedArrayBuffer counter, and dequeues the reply from a
 *   dedicated reply port with `receiveMessageOnPort`. The main thread never
 *   blocks on a worker, so a sync call cannot deadlock; it only waits for the
 *   main event loop to reach the request.
 *
 * Values cross by structured clone after encoding the kinds the subagent
 * boundary needs:
 *
 * - functions → remote callables (async, or sync when the exporter wrapped
 *   them with {@link rpcSync} and the importer is a worker);
 * - `AbortSignal` → a mirrored signal that aborts with the sender's reason;
 * - `Promise` → a promise settled when the sender's settles;
 * - `Error` → rebuilt by name through {@link registerRpcError};
 * - instances of an exported class ({@link RpcLink.exportClass}) → the
 *   importer's canonical proxy for that object ({@link RpcLink.importClass});
 * - codec-registered values ({@link RpcLink.codec}) → whatever the receiving
 *   thread's codec decodes.
 *
 * Proxies received from the other side (functions, signals, objects) travel
 * back as references and decode to the original value, so identity survives a
 * round trip. Any other class instance is refused at the sender with
 * {@link RpcEncodeError}: live objects never silently degrade into
 * prototype-less copies. The one opt-in exception is a receiver declared
 * lossy ({@link rpcLossy} functions, `exportClass(…, { lossy: true })`
 * objects): arguments sent to it copy such instances as plain data (see
 * {@link rpcLossy}); everything above still crosses as described.
 *
 * Encoding is copy-on-write, so a payload that needed none (plain session
 * data, the common case) is the caller's value itself. Its frame says so
 * (`raw`) and the receiver uses the clone as is instead of walking it for
 * tags; on large payloads that walk costs the receiving thread about as much
 * as encoding costs the sender.
 *
 * Handle lifetimes: exported functions, signals, and objects are reference
 * counted across the link. The importer releases them when its proxy is
 * garbage collected; the exporter drops its entry once every import has been
 * released. Closing the link drops everything and rejects pending calls with
 * {@link RpcClosedError}.
 *
 * @example
 * ```ts ignore
 * type MainApi = { add: RpcMethod<[number, number], number> };
 * const link = new RpcLink<WorkerApi, MainApi>(endpoint, { name: "w1↔main", sync: { port, counter } });
 * const three = link.callSync("add", 1, 2);
 * ```
 */
import type * as WorkerThreads from "node:worker_threads";

// Lazy loader: keeps node:worker_threads off main-thread startup; only worker sync RPC calls this.
let workerThreadsCache: typeof WorkerThreads | undefined;
function getReceiveMessageOnPort(): typeof WorkerThreads.receiveMessageOnPort {
	if (!workerThreadsCache) workerThreadsCache = require("node:worker_threads") as typeof WorkerThreads;
	return workerThreadsCache.receiveMessageOnPort;
}
import { errorText, logger } from "@oh-my-pi/pi-utils";

/** One RPC method: argument tuple and result. */
export interface RpcMethod<A extends unknown[], R> {
	readonly args: A;
	readonly result: R;
}

/** Method table one side of a link (or one remote object class) serves. */
export type RpcApi = Record<string, RpcMethod<unknown[], unknown>>;

/**
 * Opaque wire frame; only {@link RpcLink} produces and consumes these.
 * `raw`: `a`/`v` carries no wire tags (its encoding was the identity), so the
 * receiver skips the decode walk.
 */
export type RpcFrame =
	| { t: "call"; id: number; m: string; a: unknown[]; raw: boolean }
	| { t: "sync"; id: number; m: string; a: unknown[]; raw: boolean }
	| { t: "ok"; id: number; v: unknown; raw: boolean }
	| { t: "err"; id: number; e: unknown }
	| { t: "note"; m: string; a: unknown[]; raw: boolean }
	| { t: "abort"; sig: number; reason: unknown }
	| { t: "settle"; p: number; ok: boolean; v: unknown; raw: boolean }
	| { t: "release"; ids: Array<[number, number]> };

/** Bidirectional message channel underneath a link. */
export interface RpcEndpoint {
	send(frame: RpcFrame): void;
	/** Attach the frame handler; returns a detach function. */
	listen(handler: (frame: RpcFrame) => void): () => void;
	/**
	 * The link closed because this endpoint could not send a reply in any form, so the caller on the other side would
	 * wait for it forever. The owner ends the transport here, so that the other side sees the link close and fails
	 * that call and every other call it waits for.
	 */
	abandon?(reason: string): void;
}

/** Shared memory and reply port that let a worker block on main-thread replies. */
export interface RpcSyncChannel {
	/** Reply port; only ever drained with `receiveMessageOnPort`, never listened to. */
	readonly port: MessagePort;
	/** Index 0 increments after every reply posted to {@link port}. */
	readonly counter: Int32Array;
}

/** Custom wire representation for a value type both threads can rebuild (e.g. session tokens). */
export interface RpcCodec<T> {
	/** Unique tag on the wire. */
	readonly kind: string;
	is(value: unknown): value is T;
	encode(value: T): unknown;
	decode(data: unknown): unknown;
}

const kWireNote = Symbol("rpc.wireNote");

/** Calls from a remote-object proxy to its target object on the other thread. */
export interface RemoteObject<P extends RpcApi> {
	/** Id of the target on this link; stable for the target's lifetime. */
	readonly id: number;
	call<K extends keyof P & string>(method: K, ...args: P[K]["args"]): Promise<P[K]["result"]>;
	/** Worker importers only; the exporter's method MUST be synchronous. */
	callSync<K extends keyof P & string>(method: K, ...args: P[K]["args"]): P[K]["result"];
	notify<K extends keyof P & string>(method: K, ...args: P[K]["args"]): void;
	[kWireNote]?(method: string, args: unknown[]): void;
}

/**
 * Notify with data already prepared for the wire, not live handles or codec values.
 * Post synchronously so producers can invalidate a delta base on send failure.
 * Plain trees need no RPC tags, even for user keys named `__rpc`: the receiver
 * takes a raw frame as-is. Non-data leaves (notably Errors, which structured
 * clone alone would strip fields from) still take the full encoder.
 */
export function notifyWire<P extends RpcApi, K extends keyof P & string>(
	remote: RemoteObject<P>,
	method: K,
	...args: P[K]["args"]
): void {
	const send = remote[kWireNote];
	if (send) send(method, args);
	else remote.notify(method, ...args);
}

/** No codec or export-class probing on data-only notifications. */
function isWireData(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return typeof value !== "function" && typeof value !== "symbol";
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (!isWireData(value[i])) return false;
		}
		return true;
	}
	if (!isPlainRecord(value)) return false;
	for (const key in value) {
		if (!isWireData(value[key])) return false;
	}
	return true;
}

/** Options for {@link RpcLink.exportClass}. */
export interface RpcExportClassOptions {
	/** Importers send arguments of this class's methods lossily, as for {@link rpcLossy} functions. */
	readonly lossy?: boolean;
}

/** Exporter-side implementation of a remote-object protocol over target `T`. */
export type RpcServe<T, P extends RpcApi> = {
	[K in keyof P]: (target: T, ...args: P[K]["args"]) => P[K]["result"] | Promise<P[K]["result"]>;
};

/**
 * How a {@link remoteClass} member reaches its target: `call`, `callSync`, or `notify` with the
 * member's arguments, or `get`, a getter reading the target's current value with `callSync`.
 */
export type RemoteMode = "call" | "callSync" | "notify" | "get";

/**
 * Forwarded members of a {@link remoteClass}, by local name: the mode, sending the protocol method
 * `prefix + name`, or `[mode, method]` when the protocol names it differently.
 */
export type RemoteSpec = Readonly<Record<string, RemoteMode | readonly [RemoteMode, string]>>;

type SpecMode<E> = E extends readonly [infer M, string] ? M : E;
type SpecMethod<Pre extends string, L, E> = E extends readonly [RemoteMode, infer K] ? K : `${Pre}${L & string}`;

/** Rejects members whose protocol method `P` lacks, and `get` members over methods that need arguments. */
type ValidSpec<P extends RpcApi, Pre extends string, S> = {
	readonly [L in keyof S]: SpecMethod<Pre, L, S[L]> extends infer K extends keyof P
		? SpecMode<S[L]> extends "get"
			? [] extends P[K]["args"]
				? S[L]
				: never
			: S[L]
		: never;
};

type RemoteMember<P extends RpcApi, M, K extends keyof P> = M extends "call"
	? (...args: P[K]["args"]) => Promise<P[K]["result"]>
	: M extends "callSync"
		? (...args: P[K]["args"]) => P[K]["result"]
		: (...args: P[K]["args"]) => void;

/** Instance members a {@link remoteClass} spec `S` defines. */
export type RemoteMembers<P extends RpcApi, Pre extends string, S> = {
	-readonly [L in keyof S as SpecMode<S[L]> extends "get" ? never : L]: RemoteMember<
		P,
		SpecMode<S[L]>,
		Extract<SpecMethod<Pre, L, S[L]>, keyof P>
	>;
} & {
	readonly [L in keyof S as SpecMode<S[L]> extends "get" ? L : never]: P[Extract<
		SpecMethod<Pre, L, S[L]>,
		keyof P
	>]["result"];
};

/**
 * Base class of an importer-side proxy whose members forward unchanged to protocol `P`.
 * Members are installed once on the prototype and reach the target through a private handle,
 * so a holder of the proxy cannot bypass a subclass's guards. Subclasses that add members
 * which do more keep their own `#remote` from the constructor argument.
 *
 * @example
 * ```ts ignore
 * class RemoteBlocks extends remoteClass<AuthStorageProtocol>()({ list: "callSync", upsert: "notify" }, "blocks.") {}
 * ```
 */
export function remoteClass<P extends RpcApi>() {
	return <const S extends RemoteSpec, const Pre extends string = "">(
		spec: S & ValidSpec<P, Pre, S>,
		prefix?: Pre,
	): new (remote: RemoteObject<P>) => RemoteMembers<P, Pre, S> => {
		const entries: Array<[name: string, entry: RemoteSpec[string]]> = Object.entries(spec);
		class Forwarder {
			readonly #remote: RemoteObject<RpcApi>;

			constructor(remote: RemoteObject<RpcApi>) {
				this.#remote = remote;
			}

			static {
				for (const [name, entry] of entries) {
					const [mode, method] = typeof entry === "string" ? [entry, `${prefix ?? ""}${name}`] : entry;
					const forward =
						mode === "get"
							? function (this: Forwarder) {
									return this.#remote.callSync(method);
								}
							: function (this: Forwarder, ...args: unknown[]) {
									return this.#remote[mode](method, ...args);
								};
					// Stack traces and profiles name the member, not an anonymous forwarder.
					Object.defineProperty(forward, "name", { value: mode === "get" ? `get ${name}` : name });
					Object.defineProperty(
						this.prototype,
						name,
						mode === "get"
							? { get: forward, configurable: true }
							: { value: forward, writable: true, configurable: true },
					);
				}
			}
		}
		// The members exist only at runtime: `ValidSpec` checks the spec against `P`, each subclass's
		// `implements` clause checks the result against its API, and test/thread/remote-class.test.ts
		// pins both.
		return Forwarder as unknown as new (remote: RemoteObject<P>) => RemoteMembers<P, Pre, S>;
	};
}

/** Options for {@link RpcLink}. */
export interface RpcLinkOptions {
	/** Label for logs and error messages, e.g. `main↔w1`. */
	readonly name: string;
	/** Worker side: enables {@link RpcLink.callSync}. */
	readonly sync?: RpcSyncChannel;
	/** Main side: where sync replies go. */
	readonly syncReplies?: RpcSyncChannel;
	/**
	 * Called when this link's calls in flight go from none to some and back. An owner whose channel holds the
	 * event loop open uses it to hold it only while it waits for an answer.
	 */
	readonly onBusy?: (busy: boolean) => void;
	/** Upper bound for one sync call; a wedged main thread fails the call instead of hanging the worker. */
	readonly syncTimeoutMs?: number;
	/**
	 * A shared word another thread sets non-zero when the other end of this link is dead. A sync wait reads it on
	 * every slice of its wait (outside the reply channel, so no reply counter needs a bump) and stops instead of
	 * running out its deadline. While async calls are in flight the link reads it on the same slices; once it is
	 * set, every pending call and every later call rejects at once with the death error. The session storage
	 * thread's links set it (`../session/storage-thread-host`).
	 *
	 * A missed deadline does NOT set it when {@link syncProbe} is given: the link first asks the other end for a
	 * sign of life, and only a probe that also goes unanswered declares the death.
	 */
	readonly death?: Int32Array;
	/**
	 * How a sync call that missed its deadline asks the other end whether it lives: `method` is a handler the other
	 * end serves synchronously, and `boundMs` is how long the probe itself may wait. A reply of any kind means the
	 * other end lives, so the slow call fails to its own caller alone and the shared {@link death} word stays clear.
	 */
	readonly syncProbe?: { readonly method: string; readonly boundMs: number };
	/**
	 * Called instead of throwing when a sync call meets {@link death}, or runs out its deadline on a link whose
	 * probe found the other end gone, with the error it would have thrown; and once, when an async call first meets
	 * {@link death}. A storage link fail-stops the process here (never an error a caller catches as a write
	 * failure); what it returns is what the call throws or rejects with.
	 */
	readonly onSyncFailure?: (error: Error) => Error;
}

/** A value could not be encoded for the wire. */
export class RpcEncodeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RpcEncodeError";
	}
}

/** The link closed before the call settled, or a call was attempted after close. */
export class RpcClosedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RpcClosedError";
	}

	static forLink(link: string, reason?: string): RpcClosedError {
		return new RpcClosedError(reason ? `RPC link ${link} closed: ${reason}` : `RPC link ${link} closed`);
	}
}

/** A synchronous call got no reply within its deadline. */
export class RpcTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RpcTimeoutError";
	}
}

const DEFAULT_SYNC_TIMEOUT_MS = 120_000;
/** How often a sync wait, or a link with async calls in flight, reads a death word ({@link RpcLinkOptions.death}). */
const DEATH_POLL_MS = 50;
const TAG = "__rpc";
const atomicsAdd = Atomics.add;
const atomicsNotify = Atomics.notify;
const FN_METHOD = "\u0000fn";
const OBJ_METHOD = "\u0000obj";

type ErrorFactory = (message: string) => Error;
const errorFactories = new Map<string, ErrorFactory>();

/**
 * Register how to rebuild an error class by its `name` on the receiving
 * thread, so `instanceof` checks (abort errors, busy errors) survive a hop.
 * Own enumerable cloneable fields are copied onto the rebuilt error.
 */
export function registerRpcError(name: string, create: ErrorFactory): void {
	errorFactories.set(name, create);
}

/**
 * Rebuild an error by its class `name` as a decoded frame would, for raw handshakes that carry a class name and a
 * message outside any frame.
 */
export function rebuildRpcError(name: string, message: string): Error {
	const factory = errorFactories.get(name);
	if (factory) return factory(message);
	const error = new Error(message);
	if (name !== "Error") error.name = name;
	return error;
}

const kRpcSync = Symbol("rpc.sync");

/**
 * Mark a function so a worker importing it calls it synchronously. Only
 * meaningful for functions the main thread sends to a worker.
 */
export function rpcSync<F extends (...args: never[]) => unknown>(fn: F): F {
	Reflect.set(fn, kRpcSync, true);
	return fn;
}

const kRpcLossy = Symbol("rpc.lossy");

/**
 * Mark a function so importers send its arguments lossily: a class instance
 * no codec or exported class covers arrives as a plain record of its own
 * enumerable fields plus the values of the getters its prototypes define
 * (accessors are how classes expose data, e.g. a tool's `description`;
 * methods are behavior and are left out), copied recursively with shared
 * references and cycles preserved. Functions, proxies, signals, promises,
 * errors, exported-class objects, and codec values cross exactly as in
 * strict mode. For callbacks that must observe whatever in-process callers
 * pass (telemetry hooks); combine with {@link rpcSync} freely.
 */
export function rpcLossy<F extends (...args: never[]) => unknown>(fn: F): F {
	Reflect.set(fn, kRpcLossy, true);
	return fn;
}

const kRpcProxy = Symbol("rpc.proxy");

/**
 * Whether `value` is a proxy this thread imported over some link (a remote
 * function or an `importClass` object), so sending it back travels as a
 * reference to the other thread's original.
 */
export function isRpcProxy(value: unknown): boolean {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		Reflect.get(value, kRpcProxy) === true
	);
}

/** Per-link id this link wrote onto `value` under `key`, if any. */
function readTag(value: object, key: symbol): number | undefined {
	const tag: unknown = Reflect.get(value, key);
	return typeof tag === "number" ? tag : undefined;
}

type SyncReply = { id: number; ok: true; v: unknown; raw: boolean } | { id: number; ok: false; e: unknown };

type ErrorTag = {
	[TAG]: "err";
	name: string;
	message: string;
	stack?: string;
	cause?: unknown;
	props?: Record<string, unknown>;
	/** Own non-enumerable data fields (e.g. pi-ai's classification `errorId`); restored non-enumerable. */
	hidden?: Record<string, unknown>;
};

/** An error reply built from the text of a thrown value alone, for when the value cannot be read or sent whole. */
function textErrorTag(error: unknown): ErrorTag {
	return { [TAG]: "err", name: "Error", message: errorText(error), stack: undefined };
}

type Tagged =
	| { [TAG]: "fn"; id: number; sync: boolean; lossy: boolean }
	| { [TAG]: "sig"; id: number; aborted: boolean; reason: unknown }
	| { [TAG]: "p"; id: number }
	| { [TAG]: "obj"; kind: string; id: number; lossy: boolean }
	| { [TAG]: "back"; id: number }
	| ErrorTag
	| { [TAG]: "codec"; kind: string; data: unknown }
	| EscapeTag;

/**
 * User record that itself carries an own {@link TAG} key: `v` is the record
 * with its fields encoded, marker key included, decoded field-by-field
 * without tag interpretation.
 */
type EscapeTag = { [TAG]: "esc"; v: Record<string, unknown> };

/** Wrap `record` in an {@link EscapeTag} when it has an own {@link TAG} key. */
function escapeRecord(record: Record<string, unknown>): Record<string, unknown> {
	return Object.hasOwn(record, TAG) ? ({ [TAG]: "esc", v: record } satisfies EscapeTag) : record;
}

/**
 * Sole element of a lossy call's frame arguments when their copy reaches
 * some object twice (shared across or within arguments, or cyclic): the
 * whole argument vector, decoded cycle-safe. Never nested inside a value.
 */
type GraphArgs = { [TAG]: "graph"; v: unknown[] };

function isGraphArgs(value: unknown): value is GraphArgs {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, TAG) === "graph" &&
		Array.isArray(Reflect.get(value, "v"))
	);
}

/**
 * Write `key` onto a fresh copy as an own data property. Plain assignment
 * would run `Object.prototype`'s `__proto__` setter for that key (a field
 * JSON parsing can produce) instead of copying it.
 */
function putField(copy: Record<string, unknown>, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(copy, key, { value, enumerable: true, writable: true, configurable: true });
	} else {
		copy[key] = value;
	}
}

/** Encode state of one lossy call's argument vector. */
class PlainCopies {
	/** Source object → its encoded copy, so shared references and cycles map to one copy. */
	readonly copies = new Map<object, unknown>();
	/** Some copy was reached again: the encoded value is a graph, not a tree. */
	revisited = false;
}

/** Settles one awaited value; method syntax keeps typed resolvers assignable. */
interface Settler {
	resolve(value: unknown): void;
	reject(error: unknown): void;
}

/** Served method; method syntax lets a typed handler stand in for the untyped dispatcher. */
interface Handler {
	invoke(args: unknown[]): unknown;
}

/** Served remote-object method; method syntax lets typed `serve` entries stand in. */
interface ObjectHandler {
	invoke(target: unknown, args: unknown[]): unknown;
}

interface ExportedClass {
	is(value: unknown): boolean;
	methods: Map<string, ObjectHandler>;
	lossy: boolean;
}

/** One value this side sent: a function, signal, or exported-class object. */
interface ExportEntry {
	value: unknown;
	/** Exported-class methods; absent for functions and signals. */
	methods?: Map<string, ObjectHandler>;
	/** Sends not yet released by the importer. */
	refs: number;
	detach?: () => void;
}

/** Proxy this side holds for a value the other side sent. */
interface ImportEntry {
	ref: WeakRef<object>;
	/** Receipts since the last release, returned to the exporter on release. */
	receipts: number;
	/** Mirrored signals: the controller that aborts the proxy signal. */
	controller?: AbortController;
}

/** One end of a main↔worker RPC channel. See the module doc. */
export class RpcLink<Local extends RpcApi, Remote extends RpcApi> {
	readonly name: string;
	readonly #endpoint: RpcEndpoint;
	readonly #sync: RpcSyncChannel | undefined;
	readonly #syncReplies: RpcSyncChannel | undefined;
	readonly #syncTimeoutMs: number;
	readonly #death: Int32Array | undefined;
	readonly #syncProbe: { readonly method: string; readonly boundMs: number } | undefined;
	readonly #onSyncFailure: ((error: Error) => Error) | undefined;
	readonly #handlers = new Map<string, Handler>();
	readonly #notes = new Map<string, Handler>();
	readonly #pending = new Map<number, Settler>();
	readonly #onBusy: ((busy: boolean) => void) | undefined;
	#busy = false;
	/** Reads {@link RpcLinkOptions.death} while async calls are in flight; see {@link #readDeath}. */
	#deathTimer: NodeJS.Timeout | undefined;
	/** The error every call rejects with once the death word was read set; `undefined` while the link lives. */
	#deadError: Error | undefined;
	readonly #codecs: RpcCodec<unknown>[] = [];
	readonly #exportedClasses = new Map<string, ExportedClass>();
	readonly #importedClasses = new Map<string, (remote: RemoteObject<RpcApi>) => object>();
	readonly #detach: () => void;
	/** This link's id on values it exported; one value can be exported over several links. */
	readonly #exportKey: symbol;
	/** This link's id on proxies it imported; encoding one sends a back-reference. */
	readonly #importKey: symbol;
	#nextId = 1;
	#closed: string | undefined;
	#requestStopReason: string | undefined;

	readonly #exports = new Map<number, ExportEntry>();
	readonly #imports = new Map<number, ImportEntry>();
	readonly #promiseImports = new Map<number, PromiseWithResolvers<unknown>>();
	readonly #finalizer = new FinalizationRegistry<number>(id => this.#queueRelease(id));
	#releaseQueue: Map<number, number> | undefined;

	constructor(endpoint: RpcEndpoint, options: RpcLinkOptions) {
		this.name = options.name;
		this.#endpoint = endpoint;
		this.#sync = options.sync;
		this.#syncReplies = options.syncReplies;
		this.#syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
		this.#onBusy = options.onBusy;
		this.#death = options.death;
		this.#syncProbe = options.syncProbe;
		this.#onSyncFailure = options.onSyncFailure;
		this.#exportKey = Symbol(`rpc.export.${options.name}`);
		this.#importKey = Symbol(`rpc.import.${options.name}`);
		this.#detach = endpoint.listen(frame => this.#receive(frame));
	}

	/** Whether {@link close} ran (locally or because the transport died). */
	get closed(): boolean {
		return this.#closed !== undefined;
	}

	/** Serve `method` for {@link call} and {@link callSync} from the other side. */
	handle<K extends keyof Local & string>(
		method: K,
		fn: (...args: Local[K]["args"]) => Local[K]["result"] | Promise<Local[K]["result"]>,
	): void {
		this.#handlers.set(method, { invoke: (args: Local[K]["args"]) => fn(...args) });
	}

	/** Serve `method` for {@link notify} from the other side; the return value is ignored. */
	onNotify<K extends keyof Local & string>(method: K, fn: (...args: Local[K]["args"]) => void): void {
		this.#notes.set(method, { invoke: (args: Local[K]["args"]) => fn(...args) });
	}

	/** Register a codec; the other side must register one with the same `kind`. */
	codec<T>(codec: RpcCodec<T>): void {
		this.#codecs.push(codec);
	}

	/**
	 * Send instances matching `is` by reference: the other side, having called
	 * {@link importClass} with the same `kind`, receives one canonical proxy per
	 * object and calls `serve` through it.
	 */
	exportClass<T, P extends RpcApi>(
		kind: string,
		is: (value: unknown) => value is T,
		serve: RpcServe<T, P>,
		options?: RpcExportClassOptions,
	): void {
		const methods = new Map<string, ObjectHandler>();
		const bind = <K extends keyof P & string>(method: K): ObjectHandler => ({
			invoke: (target: T, args: P[K]["args"]) => serve[method](target, ...args),
		});
		for (const method in serve) methods.set(method, bind(method));
		this.#exportedClasses.set(kind, { is, methods, lossy: options?.lossy === true });
	}

	/** Build proxies for objects the other side exports under `kind` (see {@link exportClass}). */
	importClass<R extends object, P extends RpcApi>(kind: string, create: (remote: RemoteObject<P>) => R): void {
		this.#importedClasses.set(kind, create);
	}

	/** Call `method` on the other side. Rejects with the remote error, or {@link RpcClosedError}. */
	call<K extends keyof Remote & string>(method: K, ...args: Remote[K]["args"]): Promise<Remote[K]["result"]> {
		const { promise, resolve, reject } = Promise.withResolvers<Remote[K]["result"]>();
		this.#request(method, args, { resolve, reject });
		return promise;
	}

	/** Fire-and-forget `method` on the other side. Dropped silently once outbound requests stop. */
	notify<K extends keyof Remote & string>(method: K, ...args: Remote[K]["args"]): void {
		this.#notifyRaw(method, args);
	}

	/**
	 * Worker only: call `method` on the main thread and block until it replies.
	 * The main-side handler MUST be synchronous.
	 *
	 * @throws {RpcClosedError} after close.
	 * @throws {RpcTimeoutError} when main does not reply within the deadline.
	 * @throws the remote handler's error, rebuilt.
	 */
	callSync<K extends keyof Remote & string>(method: K, ...args: Remote[K]["args"]): Remote[K]["result"] {
		return typedResult<Remote[K]["result"]>(this.#requestSync(method, args));
	}

	/** Refuse new calls and notifications while continuing to dispatch inbound frames. */
	stopRequests(reason: string): void {
		this.#requestStopReason ??= reason;
	}

	/** Close the link: reject pending calls, drop handles, detach the endpoint. Idempotent. */
	close(reason = "closed"): void {
		if (this.#closed !== undefined) return;
		this.#closed = reason;
		this.stopRequests(reason);
		this.#detach();
		const error = RpcClosedError.forLink(this.name, reason);
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
		this.#notePending();
		for (const pending of this.#promiseImports.values()) pending.reject(error);
		this.#promiseImports.clear();
		for (const entry of this.#exports.values()) entry.detach?.();
		this.#exports.clear();
		for (const entry of this.#imports.values()) entry.controller?.abort(error);
		this.#imports.clear();
	}

	/**
	 * Tell the owner when the calls in flight go from none to some, or back ({@link RpcLinkOptions.onBusy}), and
	 * read the death word for as long as a call waits for an answer.
	 */
	#notePending(): void {
		const busy = this.#pending.size > 0;
		if (busy && this.#death !== undefined && this.#deathTimer === undefined && this.#deadError === undefined) {
			const timer = setInterval(() => this.#readDeath(), DEATH_POLL_MS);
			// The watch never holds the event loop open: it only matters while a call this thread awaits is in flight.
			timer.unref();
			this.#deathTimer = timer;
		} else if (!busy && this.#deathTimer !== undefined) {
			clearInterval(this.#deathTimer);
			this.#deathTimer = undefined;
		}
		if (busy === this.#busy) return;
		this.#busy = busy;
		this.#onBusy?.(busy);
	}

	/**
	 * The other end is dead ({@link RpcLinkOptions.death}): the error every call on this link now gets, built once
	 * through {@link RpcLinkOptions.onSyncFailure}, or `undefined` while it lives. Reading it set rejects every call
	 * already waiting: a reply can no longer come.
	 */
	#readDeath(): Error | undefined {
		if (this.#deadError !== undefined) return this.#deadError;
		if (this.#death === undefined || Atomics.load(this.#death, 0) === 0) return undefined;
		const error = this.#syncFailure(RpcClosedError.forLink(this.name, "the other end is dead"));
		this.#deadError = error;
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
		this.#notePending();
		for (const pending of this.#promiseImports.values()) pending.reject(error);
		this.#promiseImports.clear();
		return error;
	}

	#syncFailure(error: Error): Error {
		return this.#onSyncFailure ? this.#onSyncFailure(error) : error;
	}

	/**
	 * Close the link and ask the endpoint to end its transport ({@link RpcEndpoint.abandon}). Never throws: it runs
	 * where a reply could not be sent, and each step that fails is logged and skips neither the other nor the caller.
	 */
	#abandon(reason: string): void {
		const step = (name: string, run: () => void): void => {
			try {
				run();
			} catch (error) {
				try {
					logger.error("RPC link abandon step failed", { link: this.name, step: name, error: errorText(error) });
				} catch {}
			}
		};
		step("log", () => logger.error("RPC reply could not be sent; abandoning the link", { link: this.name, reason }));
		step("close", () => this.close(reason));
		step("end transport", () => this.#endpoint.abandon?.(reason));
	}

	#request(method: string, args: unknown[], settler: Settler, lossy = false): void {
		if (this.#requestStopReason !== undefined) {
			settler.reject(RpcClosedError.forLink(this.name, this.#requestStopReason));
			return;
		}
		// The other end died: this call cannot be answered, so it fails now instead of waiting for a close.
		const dead = this.#readDeath();
		if (dead !== undefined) {
			settler.reject(dead);
			return;
		}
		let encoded: unknown[];
		try {
			encoded = this.#encodeArgs(args, lossy);
		} catch (error) {
			settler.reject(error);
			return;
		}
		const id = this.#nextId++;
		this.#pending.set(id, settler);
		this.#notePending();
		try {
			this.#endpoint.send({ t: "call", id, m: method, a: encoded, raw: encoded === args });
		} catch (error) {
			// DataCloneError: fail this one call, never the link.
			this.#pending.delete(id);
			this.#notePending();
			settler.reject(error);
		}
	}

	#notifyRaw(method: string, args: unknown[], lossy = false, wire = false): void {
		if (this.#requestStopReason !== undefined) return;
		const encoded = wire && isWireData(args) ? args : this.#encodeArgs(args, lossy);
		this.#endpoint.send({ t: "note", m: method, a: encoded, raw: encoded === args });
	}

	#requestSync(method: string, args: unknown[], lossy = false): unknown {
		const sync = this.#sync;
		if (!sync) throw new Error(`RPC link ${this.name} has no sync channel`);
		if (this.#requestStopReason !== undefined) throw RpcClosedError.forLink(this.name, this.#requestStopReason);
		if (this.#death && Atomics.load(this.#death, 0) !== 0) {
			throw this.#syncFailure(RpcClosedError.forLink(this.name, "the other end is dead"));
		}
		const id = this.#nextId++;
		const encoded = this.#encodeArgs(args, lossy);
		this.#endpoint.send({ t: "sync", id, m: method, a: encoded, raw: encoded === args });
		const deadline = performance.now() + this.#syncTimeoutMs;
		for (;;) {
			// Load before draining: a reply posted after the drain bumps the counter and voids the wait.
			const seen = Atomics.load(sync.counter, 0);
			const received = getReceiveMessageOnPort()(sync.port);
			if (received) {
				const reply: SyncReply = received.message;
				// A late reply to an earlier call that timed out; its caller already gave up.
				if (reply.id !== id) continue;
				if (!reply.ok) throw this.#decode(reply.e);
				return reply.raw ? reply.v : this.#decode(reply.v);
			}
			// The death word is set before anyone could bump the counter, so a wake for it reads it here.
			if (this.#death && Atomics.load(this.#death, 0) !== 0) {
				throw this.#syncFailure(RpcClosedError.forLink(this.name, `the other end died during sync RPC ${method}`));
			}
			const remaining = deadline - performance.now();
			if (remaining <= 0) {
				const timeout = new RpcTimeoutError(
					`Sync RPC ${method} on ${this.name} got no reply within ${this.#syncTimeoutMs}ms`,
				);
				// Without a death word a missed deadline fails this call alone, as before. With one, a missed deadline
				// is this call's latency unless the other end answers no liveness probe either: only then is the death
				// declared through the shared word, which stops every other client's wait too.
				if (!this.#death) throw timeout;
				if (this.#probeAlive()) throw timeout;
				Atomics.store(this.#death, 0, 1);
				throw this.#syncFailure(timeout);
			}
			// With a death word, wait in slices and read it after each: the death wake comes outside the reply channel.
			Atomics.wait(sync.counter, 0, seen, this.#death ? Math.min(remaining, DEATH_POLL_MS) : remaining);
		}
	}

	/**
	 * After a sync call missed its deadline: ask the other end whether it lives, within the probe's own bound. A
	 * reply of any kind to the probe says it serves frames, so the missed deadline was latency. `false` when the link
	 * has no probe ({@link RpcLinkOptions.syncProbe}), when it is closed or already known dead, or when the probe
	 * itself got no reply.
	 */
	#probeAlive(): boolean {
		const probe = this.#syncProbe;
		const sync = this.#sync;
		if (!probe || !sync || this.#closed !== undefined) return false;
		if (this.#death && Atomics.load(this.#death, 0) !== 0) return false;
		const id = this.#nextId++;
		try {
			this.#endpoint.send({ t: "sync", id, m: probe.method, a: [id], raw: true });
		} catch {
			return false;
		}
		const deadline = performance.now() + probe.boundMs;
		for (;;) {
			const seen = Atomics.load(sync.counter, 0);
			const received = getReceiveMessageOnPort()(sync.port);
			if (received) {
				const reply: SyncReply = received.message;
				// Any reply to the probe means the other end served a frame: it lives. A late reply to the call that
				// just gave up is dropped here, as a late reply to any abandoned call is.
				if (reply.id === id) return true;
				continue;
			}
			if (this.#death && Atomics.load(this.#death, 0) !== 0) return false;
			const left = deadline - performance.now();
			if (left <= 0) return false;
			Atomics.wait(sync.counter, 0, seen, Math.min(left, DEATH_POLL_MS));
		}
	}

	#receive(frame: RpcFrame): void {
		if (this.#closed !== undefined) return;
		switch (frame.t) {
			case "call":
				this.#serveAsync(frame.id, frame.m, frame.a, frame.raw);
				return;
			case "sync":
				this.#serveSync(frame.id, frame.m, frame.a, frame.raw);
				return;
			case "ok":
			case "err": {
				const pending = this.#pending.get(frame.id);
				if (!pending) return;
				this.#pending.delete(frame.id);
				this.#notePending();
				try {
					if (frame.t === "ok") pending.resolve(frame.raw ? frame.v : this.#decode(frame.v));
					else pending.reject(this.#decode(frame.e));
				} catch (error) {
					pending.reject(error);
				}
				return;
			}
			case "note":
				try {
					if (frame.m === OBJ_METHOD) {
						this.#dispatch(frame.m, this.#decodeArgs(frame.a, frame.raw));
						return;
					}
					const handler = this.#notes.get(frame.m);
					if (!handler) {
						logger.warn("RPC notification has no handler", { link: this.name, method: frame.m });
						return;
					}
					handler.invoke(this.#decodeArgs(frame.a, frame.raw));
				} catch (error) {
					logger.error("RPC notification handler threw", { link: this.name, method: frame.m, error });
				}
				return;
			case "abort": {
				const imported = this.#imports.get(frame.sig);
				imported?.controller?.abort(this.#decode(frame.reason));
				return;
			}
			case "settle": {
				const pending = this.#promiseImports.get(frame.p);
				if (!pending) return;
				this.#promiseImports.delete(frame.p);
				try {
					const value = frame.raw ? frame.v : this.#decode(frame.v);
					if (frame.ok) pending.resolve(value);
					else pending.reject(value);
				} catch (error) {
					pending.reject(error);
				}
				return;
			}
			case "release":
				for (const [id, count] of frame.ids) this.#unref(id, count);
				return;
		}
	}

	#serveAsync(id: number, method: string, wireArgs: unknown[], raw: boolean): void {
		// An async caller has no deadline: it waits for this one reply. Like the sync reply, a reply that cannot be
		// sent is replaced by the send failure, then by that failure's text alone. When no form can be sent, the link
		// is abandoned: its caller then sees the link close instead of waiting for a reply that never comes.
		const reply = (frame: RpcFrame): void => {
			try {
				this.#endpoint.send(frame);
			} catch (error) {
				try {
					this.#endpoint.send({ t: "err", id, e: this.#encodeErrorOrText(error) });
				} catch (error) {
					try {
						this.#endpoint.send({ t: "err", id, e: textErrorTag(error) });
					} catch (e) {
						this.#abandon(`the reply to ${method} could not be sent: ${errorText(e)}`);
					}
				}
			}
		};
		const fail = (error: unknown): void => {
			if (this.#closed !== undefined) return;
			reply({ t: "err", id, e: this.#encodeErrorOrText(error) });
		};
		let result: unknown;
		try {
			result = this.#dispatch(method, this.#decodeArgs(wireArgs, raw));
		} catch (error) {
			fail(error);
			return;
		}
		void (async () => {
			let value: unknown;
			try {
				// One `await` settles once: a returned promise whose `constructor` or `then` throws becomes a rejection
				// here, and a `then` that calls both callbacks cannot make a second reply.
				value = await result;
			} catch (error) {
				fail(error);
				return;
			}
			if (this.#closed !== undefined) return;
			let frame: RpcFrame;
			try {
				const encoded = this.#encode(value);
				frame = { t: "ok", id, v: encoded, raw: encoded === value };
			} catch (error) {
				// The result could not be encoded: report that instead of leaving the caller hanging.
				fail(error);
				return;
			}
			reply(frame);
		})();
	}

	#encodeErrorOrText(error: unknown): unknown {
		try {
			return this.#encodeError(error);
		} catch {
			return textErrorTag(error);
		}
	}

	#serveSync(id: number, method: string, wireArgs: unknown[], raw: boolean): void {
		const channel = this.#syncReplies;
		if (!channel) {
			logger.error("Sync RPC received without a reply channel", { link: this.name, method });
			return;
		}
		try {
			let reply: SyncReply;
			try {
				const result = this.#dispatch(method, this.#decodeArgs(wireArgs, raw));
				if (result instanceof Promise) {
					result.catch(() => {});
					throw new Error(`Sync RPC ${method} has an async handler`);
				}
				const encoded = this.#encode(result);
				reply = { id, ok: true, v: encoded, raw: encoded === result };
			} catch (error) {
				reply = { id, ok: false, e: this.#encodeErrorOrText(error) };
			}
			try {
				channel.port.postMessage(reply);
			} catch (error) {
				try {
					channel.port.postMessage({ id, ok: false, e: this.#encodeErrorOrText(error) } satisfies SyncReply);
				} catch (error) {
					try {
						channel.port.postMessage({ id, ok: false, e: textErrorTag(error) } satisfies SyncReply);
					} catch (e) {
						try {
							logger.error("Sync RPC reply could not be sent", { link: this.name, method, error: errorText(e) });
						} catch {}
						return;
					}
				}
			}
		} finally {
			atomicsAdd(channel.counter, 0, 1);
			atomicsNotify(channel.counter, 0);
		}
	}

	#dispatch(method: string, args: unknown[]): unknown {
		if (method === FN_METHOD) {
			const [fnId, ...rest] = args;
			const entry = typeof fnId === "number" ? this.#exports.get(fnId) : undefined;
			if (!entry || typeof entry.value !== "function") {
				throw new Error(`Remote function ${String(fnId)} was released`);
			}
			return entry.value(...rest);
		}
		if (method === OBJ_METHOD) {
			const [objId, name, ...rest] = args;
			const entry = typeof objId === "number" ? this.#exports.get(objId) : undefined;
			const handler = typeof name === "string" ? entry?.methods?.get(name) : undefined;
			if (!entry || !handler) throw new Error(`Remote object ${String(objId)} has no method ${String(name)}`);
			return handler.invoke(entry.value, rest);
		}
		const handler = this.#handlers.get(method);
		if (!handler) throw new Error(`RPC method ${method} is not served by ${this.name}`);
		return handler.invoke(args);
	}

	/** Wire form of `args`; `args` itself when nothing inside needed encoding (never in lossy mode). */
	#encodeArgs(args: unknown[], lossy: boolean): unknown[] {
		if (lossy) {
			// One copy table for the whole vector: an object passed in two positions arrives as one object.
			const copies = new PlainCopies();
			const encoded: unknown[] = [];
			for (const arg of args) encoded.push(this.#encode(arg, copies));
			return copies.revisited ? [{ [TAG]: "graph", v: encoded } satisfies GraphArgs] : encoded;
		}
		const encoded = this.#encode(args);
		return Array.isArray(encoded) ? encoded : args;
	}

	#decodeArgs(args: unknown[], raw: boolean): unknown[] {
		if (raw) return args;
		const [only] = args;
		if (args.length === 1 && isGraphArgs(only)) return this.#decodeGraph(only.v);
		const decoded = this.#decode(args);
		return Array.isArray(decoded) ? decoded : [];
	}

	/**
	 * Copy-on-write encode: returns `value` itself when nothing inside needed
	 * encoding. With `copies` (lossy mode), containers are always copied and
	 * otherwise-refused class instances become plain copies.
	 */
	#encode(value: unknown, copies?: PlainCopies): unknown {
		if (typeof value === "function") {
			const back = readTag(value, this.#importKey);
			if (back !== undefined) return { [TAG]: "back", id: back } satisfies Tagged;
			const id = this.#export(value);
			return {
				[TAG]: "fn",
				id,
				sync: Reflect.get(value, kRpcSync) === true,
				lossy: Reflect.get(value, kRpcLossy) === true,
			} satisfies Tagged;
		}
		if (typeof value === "symbol") {
			if (copies) return undefined;
			throw new RpcEncodeError(`Cannot send symbol ${String(value)} across threads`);
		}
		if (value === null || typeof value !== "object") return value;
		const back = readTag(value, this.#importKey);
		if (back !== undefined) return { [TAG]: "back", id: back } satisfies Tagged;
		for (const codec of this.#codecs) {
			if (codec.is(value)) {
				return { [TAG]: "codec", kind: codec.kind, data: this.#encode(codec.encode(value), copies) };
			}
		}
		for (const [kind, exported] of this.#exportedClasses) {
			if (exported.is(value)) {
				return {
					[TAG]: "obj",
					kind,
					id: this.#export(value, exported.methods),
					lossy: exported.lossy,
				} satisfies Tagged;
			}
		}
		if (copies) {
			const known = copies.copies.get(value);
			if (known !== undefined) {
				copies.revisited = true;
				return known;
			}
			if (Array.isArray(value)) {
				const copy: unknown[] = [];
				copies.copies.set(value, copy);
				for (const item of value) copy.push(this.#encode(item, copies));
				return copy;
			}
			if (isPlainRecord(value)) {
				const copy: Record<string, unknown> = {};
				// Revisits must reach the escape wrapper, never the bare marker-bearing copy.
				const wire = Object.hasOwn(value, TAG) ? ({ [TAG]: "esc", v: copy } satisfies EscapeTag) : copy;
				copies.copies.set(value, wire);
				for (const key in value) putField(copy, key, this.#encode(value[key], copies));
				return wire;
			}
		}
		if (Array.isArray(value)) {
			let copy: unknown[] | undefined;
			for (let i = 0; i < value.length; i++) {
				const item = value[i];
				const encoded = this.#encode(item);
				if (encoded !== item && !copy) copy = value.slice(0, i);
				copy?.push(encoded);
			}
			return copy ?? value;
		}
		if (isPlainRecord(value)) {
			let copy: Record<string, unknown> | undefined;
			for (const key in value) {
				const item = value[key];
				const encoded = this.#encode(item);
				if (encoded !== item && !copy) copy = { ...value };
				if (copy) copy[key] = encoded;
			}
			return escapeRecord(copy ?? value);
		}
		if (value instanceof Error) return this.#encodeError(value);
		if (value instanceof AbortSignal) return this.#exportSignal(value);
		if (value instanceof Promise) return this.#exportPromise(value);
		if (isStructuredData(value)) return value;
		// A proxy imported over another link is live; a copy of it would be meaningless.
		if (copies && Reflect.get(value, kRpcProxy) !== true) return this.#plainCopy(value, copies);
		throw new RpcEncodeError(
			`Cannot send ${value.constructor?.name ?? "object"} instance across threads (${this.name})`,
		);
	}

	/**
	 * Lossy copy of class instance `value` (see {@link rpcLossy}): own
	 * enumerable fields, then getter values from the prototype chain below
	 * `Object.prototype` (nearest definition wins). A field or getter that
	 * throws is left out.
	 */
	#plainCopy(value: object, copies: PlainCopies): Record<string, unknown> {
		const copy: Record<string, unknown> = {};
		// Escape conservatively: any `__rpc` field or getter may land in the copy.
		const wire = TAG in value ? ({ [TAG]: "esc", v: copy } satisfies EscapeTag) : copy;
		copies.copies.set(value, wire);
		const copyField = (key: string): void => {
			let item: unknown;
			try {
				item = Reflect.get(value, key);
			} catch {
				return;
			}
			putField(copy, key, this.#encode(item, copies));
		};
		for (const key in value) {
			if (Object.hasOwn(value, key)) copyField(key);
		}
		// Keys a nearer prototype already defines shadow a farther getter of the same name.
		const seen = new Set<string>();
		for (
			let proto: object | null = Object.getPrototypeOf(value);
			proto !== null && proto !== Object.prototype;
			proto = Object.getPrototypeOf(proto)
		) {
			for (const key of Object.getOwnPropertyNames(proto)) {
				if (seen.has(key) || Object.hasOwn(value, key)) continue;
				seen.add(key);
				if (typeof Object.getOwnPropertyDescriptor(proto, key)?.get === "function") copyField(key);
			}
		}
		return wire;
	}

	/** Decode a {@link GraphArgs} vector in place, stopping at objects already decoded. */
	#decodeGraph(args: unknown[]): unknown[] {
		const visited = new Map<object, unknown>();
		for (let i = 0; i < args.length; i++) args[i] = this.#decode(args[i], visited);
		return args;
	}

	/**
	 * Decode in place; `visited` (graph arguments only) maps each wire object
	 * already reached to its decoded value, so shared and cyclic references
	 * decode once.
	 */
	#decode(value: unknown, visited?: Map<object, unknown>): unknown {
		if (value === null || typeof value !== "object") return value;
		if (visited) {
			if (visited.has(value)) return visited.get(value);
			visited.set(value, value);
		}
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i++) value[i] = this.#decode(value[i], visited);
			return value;
		}
		if (!isPlainRecord(value)) return value;
		if (isTagged(value)) return this.#decodeTagged(value, visited);
		return this.#decodeFields(value, visited);
	}

	/** Decode each field of `record` in place, without reading `record` itself as a tag. */
	#decodeFields(record: Record<string, unknown>, visited: Map<object, unknown> | undefined): Record<string, unknown> {
		for (const key in record) record[key] = this.#decode(record[key], visited);
		return record;
	}

	#decodeTagged(tagged: Tagged, visited: Map<object, unknown> | undefined): unknown {
		switch (tagged[TAG]) {
			case "esc": {
				const record = tagged.v;
				if (visited) {
					// Map the wrapper first: a cycle through this record re-enters via the wrapper.
					visited.set(tagged, record);
					if (visited.has(record)) return record;
					visited.set(record, record);
				}
				return this.#decodeFields(record, visited);
			}
			case "fn":
				return this.#importFunction(tagged.id, tagged.sync, tagged.lossy);
			case "sig":
				return this.#importSignal(tagged.id, tagged.aborted, tagged.reason);
			case "p":
				return this.#importPromise(tagged.id);
			case "obj":
				return this.#importObject(tagged.kind, tagged.id, tagged.lossy);
			case "back": {
				const entry = this.#exports.get(tagged.id);
				if (!entry) throw new Error(`Back-reference ${tagged.id} on ${this.name} names a released value`);
				return entry.value;
			}
			case "err":
				return this.#decodeError(tagged);
			case "codec": {
				const codec = this.#codecs.find(candidate => candidate.kind === tagged.kind);
				if (!codec) throw new Error(`No RPC codec for ${tagged.kind} on ${this.name}`);
				return codec.decode(this.#decode(tagged.data, visited));
			}
		}
	}

	#encodeError(error: unknown): unknown {
		if (!(error instanceof Error)) {
			try {
				const encoded = this.#encode(error);
				structuredClone(encoded);
				return encoded;
			} catch {
				return String(error);
			}
		}
		const tag: ErrorTag = { [TAG]: "err", name: error.name, message: error.message, stack: error.stack };
		// Own data fields only: inherited WebIDL accessors (DOMException `code`/`name`) cannot be reassigned.
		for (const key of Object.getOwnPropertyNames(error)) {
			if (key === "name" || key === "message" || key === "stack" || key === "cause") continue;
			const descriptor = Object.getOwnPropertyDescriptor(error, key);
			if (!descriptor || !("value" in descriptor)) continue;
			try {
				const encoded = this.#encode(descriptor.value);
				structuredClone(encoded);
				const bucket = descriptor.enumerable ? (tag.props ??= {}) : (tag.hidden ??= {});
				bucket[key] = encoded;
			} catch {
				// Unsendable field (live handle, socket): drop it, keep the error.
			}
		}
		if (error.cause !== undefined) tag.cause = this.#encodeError(error.cause);
		return tag;
	}

	#decodeError(tagged: ErrorTag): Error {
		const error = rebuildRpcError(tagged.name, tagged.message);
		if (tagged.stack) Reflect.set(error, "stack", tagged.stack);
		if (tagged.cause !== undefined) Reflect.set(error, "cause", this.#decode(tagged.cause));
		// Field buckets are protocol containers: an error field named `__rpc` must not read as a tag.
		const hidden = tagged.hidden === undefined ? undefined : this.#decodeFields(tagged.hidden, undefined);
		if (hidden !== undefined) {
			for (const key in hidden) {
				try {
					Object.defineProperty(error, key, {
						value: hidden[key],
						enumerable: false,
						configurable: true,
						writable: true,
					});
				} catch {
					// Non-configurable on the rebuilt class; the constructor already set it.
				}
			}
		}
		const props = tagged.props === undefined ? undefined : this.#decodeFields(tagged.props, undefined);
		if (props !== undefined) {
			for (const key in props) {
				try {
					Reflect.set(error, key, props[key]);
				} catch {
					// Read-only on the rebuilt class; the constructor already set it.
				}
			}
		}
		return error;
	}

	/** Register `value` (or bump its count) in the export table; returns its id on this link. */
	#export(value: object, methods?: Map<string, ObjectHandler>): number {
		const known = readTag(value, this.#exportKey);
		const existing = known === undefined ? undefined : this.#exports.get(known);
		if (existing && known !== undefined) {
			existing.refs++;
			return known;
		}
		const id = this.#nextId++;
		Reflect.set(value, this.#exportKey, id);
		this.#exports.set(id, { value, methods, refs: 1 });
		return id;
	}

	/** Canonical proxy per id: reuse a live one, else build it and arm release-on-GC. */
	#adopt<T extends object>(id: number, build: () => T, controller?: AbortController): T {
		const known = this.#imports.get(id);
		const existing = known?.ref.deref();
		if (known && existing) {
			known.receipts++;
			return typedResult<T>(existing);
		}
		const proxy = build();
		Reflect.set(proxy, this.#importKey, id);
		Reflect.set(proxy, kRpcProxy, true);
		this.#imports.set(id, { ref: new WeakRef(proxy), receipts: (known?.receipts ?? 0) + 1, controller });
		this.#finalizer.register(proxy, id);
		return proxy;
	}

	#importFunction(id: number, sync: boolean, lossy: boolean): (...args: unknown[]) => unknown {
		return this.#adopt(id, () =>
			sync && this.#sync
				? (...args: unknown[]): unknown => this.#requestSync(FN_METHOD, [id, ...args], lossy)
				: (...args: unknown[]): Promise<unknown> => {
						const { promise, resolve, reject } = Promise.withResolvers<unknown>();
						this.#request(FN_METHOD, [id, ...args], { resolve, reject }, lossy);
						return promise;
					},
		);
	}

	#importObject(kind: string, id: number, lossy: boolean): object {
		const create = this.#importedClasses.get(kind);
		if (!create) throw new Error(`No imported class ${kind} on ${this.name}`);
		return this.#adopt(id, () => create(this.#remoteObject(id, lossy)));
	}

	#remoteObject(id: number, lossy: boolean): RemoteObject<RpcApi> {
		return {
			id,
			call: (method, ...args) => {
				const { promise, resolve, reject } = Promise.withResolvers<unknown>();
				this.#request(OBJ_METHOD, [id, method, ...args], { resolve, reject }, lossy);
				return promise;
			},
			callSync: (method, ...args) => this.#requestSync(OBJ_METHOD, [id, method, ...args], lossy),
			notify: (method, ...args) => this.#notifyRaw(OBJ_METHOD, [id, method, ...args], lossy),
			[kWireNote]: (method, args) => this.#notifyRaw(OBJ_METHOD, [id, method, ...args], lossy, true),
		};
	}

	#exportSignal(signal: AbortSignal): Tagged {
		const known = readTag(signal, this.#exportKey);
		const fresh = known === undefined || !this.#exports.has(known);
		const id = this.#export(signal);
		const entry = this.#exports.get(id);
		if (fresh && entry && !signal.aborted) {
			const onAbort = (): void => {
				if (this.#closed !== undefined) return;
				this.#endpoint.send({ t: "abort", sig: id, reason: this.#encodeError(signal.reason) });
			};
			signal.addEventListener("abort", onAbort, { once: true });
			entry.detach = () => signal.removeEventListener("abort", onAbort);
		}
		return {
			[TAG]: "sig",
			id,
			aborted: signal.aborted,
			reason: signal.aborted ? this.#encodeError(signal.reason) : undefined,
		};
	}

	#importSignal(id: number, aborted: boolean, reason: unknown): AbortSignal {
		const known = this.#imports.get(id);
		const existing = known?.ref.deref();
		if (known && existing instanceof AbortSignal) {
			known.receipts++;
			return existing;
		}
		const controller = new AbortController();
		if (aborted) controller.abort(this.#decode(reason));
		return this.#adopt(id, () => controller.signal, controller);
	}

	#exportPromise(promise: Promise<unknown>): Tagged {
		const known = readTag(promise, this.#exportKey);
		if (known !== undefined) return { [TAG]: "p", id: known };
		const id = this.#nextId++;
		Reflect.set(promise, this.#exportKey, id);
		const settle = (ok: boolean, value: unknown): void => {
			if (this.#closed !== undefined) return;
			// Its settle frame goes out once: a later export of the settled promise needs a fresh id and frame.
			Reflect.deleteProperty(promise, this.#exportKey);
			try {
				const encoded = ok ? this.#encode(value) : this.#encodeError(value);
				this.#endpoint.send({ t: "settle", p: id, ok, v: encoded, raw: encoded === value });
			} catch (error) {
				this.#endpoint.send({ t: "settle", p: id, ok: false, v: this.#encodeError(error), raw: false });
			}
		};
		promise.then(
			value => settle(true, value),
			error => settle(false, error),
		);
		return { [TAG]: "p", id };
	}

	#importPromise(id: number): Promise<unknown> {
		// A pending promise keeps its id across exports, and its one settle frame settles every import of it.
		let pending = this.#promiseImports.get(id);
		if (!pending) {
			pending = Promise.withResolvers<unknown>();
			this.#promiseImports.set(id, pending);
		}
		return pending.promise;
	}

	#queueRelease(id: number): void {
		if (this.#closed !== undefined) return;
		const imported = this.#imports.get(id);
		// A newer proxy for the same id is alive; it carries the receipts forward.
		if (!imported || imported.ref.deref()) return;
		this.#imports.delete(id);
		if (!this.#releaseQueue) {
			this.#releaseQueue = new Map();
			queueMicrotask(() => this.#flushReleases());
		}
		this.#releaseQueue.set(id, (this.#releaseQueue.get(id) ?? 0) + imported.receipts);
	}

	#flushReleases(): void {
		const queue = this.#releaseQueue;
		this.#releaseQueue = undefined;
		if (!queue || this.#closed !== undefined) return;
		this.#endpoint.send({ t: "release", ids: [...queue] });
	}

	#unref(id: number, count: number): void {
		const entry = this.#exports.get(id);
		if (!entry) return;
		entry.refs -= count;
		if (entry.refs > 0) return;
		entry.detach?.();
		this.#exports.delete(id);
	}
}

/**
 * Trust-boundary conversion: a decoded wire value is the type its protocol
 * declares. Method-parameter bivariance lets the typed sink accept `unknown`.
 */
function typedResult<T>(value: unknown): T {
	let result!: T;
	const sink: { put(item: unknown): void } = {
		put: (item: T) => {
			result = item;
		},
	};
	sink.put(value);
	return result;
}

function isPlainRecord(value: object): value is Record<string, unknown> {
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isTagged(value: Record<string, unknown>): value is Tagged {
	return typeof value[TAG] === "string";
}

/** Built-in structured-clone types passed through without walking. */
function isStructuredData(value: object): boolean {
	return (
		value instanceof Date ||
		value instanceof RegExp ||
		value instanceof Map ||
		value instanceof Set ||
		value instanceof ArrayBuffer ||
		value instanceof SharedArrayBuffer ||
		ArrayBuffer.isView(value) ||
		value instanceof Blob
	);
}

registerRpcError("AbortError", message => new DOMException(message, "AbortError"));
registerRpcError("TimeoutError", message => new DOMException(message, "TimeoutError"));
registerRpcError("RpcClosedError", message => new RpcClosedError(message));
registerRpcError("RpcTimeoutError", message => new RpcTimeoutError(message));
registerRpcError("RpcEncodeError", message => new RpcEncodeError(message));
