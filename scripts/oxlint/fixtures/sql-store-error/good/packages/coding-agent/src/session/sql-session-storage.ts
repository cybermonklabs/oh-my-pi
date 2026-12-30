// Each form the store may throw or build, which omp/sql-store-error lists, at least once: a mutant that drops a list
// entry or an allowance turns this tree red.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	ConcatSink,
	type FileLockHandle,
	getBlobsDir,
	isEnoent,
	logger,
	postmortem,
	Snowflake,
	toError as asError,
} from "@oh-my-pi/pi-utils";
import { digestStream } from "../utils/file-hash";
import { BLOB_PREFIX, decodeJsonEscapes } from "./blob-store";
import { emptyReadCover, IndexedSessionStorage, SessionAppendBatchRolledBackError } from "./indexed-session-storage";
import {
	canonicalSessionIdPrefixEnd,
	driverText,
	isCanonicalSessionIdPrefix,
	isSessionStoreOutage,
	MAX_SESSION_HEADER_NESTING,
	MAX_STORED_SESSION_ID_CHARS,
	readClientArray,
	SessionCaptureReservedError,
	SessionClaimRefusedError,
	SessionLeaseLostError,
	SessionReadConflictError,
	SessionWriteConflictError,
	SqlDriverError,
	sessionHeaderIdInPrefix,
	sessionIdRowKey,
	sessionLeaseId,
	storeUnavailable,
	storedSessionHeader,
	storedSessionId,
	tryAcquireSessionLease,
} from "./session-storage";
import { SESSION_TITLE_SLOT_BYTES, SESSION_TITLE_SLOT_ENTRY_TYPE } from "./session-entries";
import { CANONICAL_SESSION_ID_RE } from "./session-id-format";
import { decodeSpendSummary, encodeSpendSummary } from "./session-spend";
import { STALE_STAGING_MS, utf8PartEnd, utf8Parts } from "./session-staging";
import { eexist, enoent } from "./session-storage-errors";
import type { SessionTitleUpdate } from "./session-title-slot";
// Every name a type, from a module the rule does not list: it builds nothing, as `import type` does.
import { type ZzSessionRow } from "./zz-session-rows";
import { PG_CONDITIONAL_PARAMETERS, PG_REPAIR_RETRIES, pgOpening } from "./sql-session-postgres-settings";
// A listed name of a listed module, re-exported under another name.
export { BLOB_PREFIX as LISTED_PREFIX } from "./blob-store";

/** The one factory of store messages: it writes the prefix before the text it is given. */
class StoreError extends Error {
	constructor(
		message: string,
		readonly reason?: string,
		options?: ErrorOptions,
	) {
		super(`SqlSessionStorage: ${message}`, options);
		this.name = "StoreError";
	}
}

/** A class of the module that extends StoreError, and one that extends that. */
class FenceLockRefused extends StoreError {
	constructor(readonly refusal: unknown) {
		super("a fence's lock read was refused within its bound", undefined, { cause: refusal });
	}
}
class LateFenceLockRefused extends FenceLockRefused {}

/** The listed error classes the module declares. */
export class SessionRenameRaceError extends Error {
	constructor(src: string) {
		super(`Session rename of ${src} met a new session`);
	}
}
class LeaseFenceCause extends Error {}

/** Classes of the module that build no error: one that extends nothing, one that extends a listed import. */
class Tier {
	constructor(readonly name: string) {}
}
class Storage extends IndexedSessionStorage {}

export class Store {
	/** The listed helper: each return is the rollback failure's AggregateError, with its StoreError cause. */
	async #sqliteRollbackFailure(err: unknown, again: unknown): Promise<AggregateError> {
		const message = "a SQLite transaction failed and its ROLLBACK failed too";
		return new AggregateError([err, again], message, { cause: new StoreError(message) });
	}

	/** The listed helpers that return a StoreError, thrown with a plain call. */
	#alterRefusal(columns: readonly string[], cause: unknown): StoreError {
		return new StoreError(`the store's login may not add the columns ${columns.join(", ")}`, undefined, { cause });
	}

	#grantsRefusal(lacking: string): StoreError {
		return new StoreError(`the store's login lacks ${lacking}`);
	}

	/** A listed helper whose every path ends in a `return` or a `throw`: an `if` with an `else`, and a `try`. */
	#unmeasured(path: string): StoreError {
		if (path === "") {
			throw new StoreError("a row with no path");
		} else if (path.startsWith(BLOB_PREFIX)) {
			return new StoreError(`the blob row ${decodeJsonEscapes(path).text} has no byte_len`);
		}
		try {
			return new StoreError(`the row ${path} has no byte_len`);
		} finally {
			logger.debug("a row no build measured", { cover: emptyReadCover(0, 0) });
		}
	}

	async thrown(kind: number, path: string, work: Promise<void>): Promise<void> {
		switch (kind) {
			case 0:
				throw new StoreError("a write was refused");
			case 1:
				throw new FenceLockRefused(path);
			case 2:
				throw new LateFenceLockRefused(path);
			case 3:
				throw new SessionAppendBatchRolledBackError(path, undefined);
			case 4:
				throw new SessionLeaseLostError(path, "id");
			case 5:
				throw new SessionReadConflictError(path);
			case 6:
				throw new SessionWriteConflictError(path, 1, 2);
			case 7:
				throw eexist(path);
			case 8:
				throw enoent(path);
			case 9:
				throw storeUnavailable("lease check timed out", Object.assign(new LeaseFenceCause(""), { errno: "55P03" }));
			case 10:
				throw new SessionRenameRaceError(path);
			case 11:
				throw await this.#sqliteRollbackFailure(path, undefined);
			case 12:
				return Promise.reject(new StoreError("a rejection"));
			case 13:
				try {
					await work;
				} catch (err) {
					if (err instanceof AggregateError) logger.warn("a rollback failure");
					throw err;
				}
				return;
			case 14:
				return work.catch(err => {
					throw err;
				});
			case 15:
				return work.then(undefined, err => Promise.reject(err));
			case 16:
				throw new SessionCaptureReservedError(path);
			case 17: {
				// A refusal named once, by a `const` of this function, and thrown where each of its paths reaches.
				const refusal = new SessionClaimRefusedError(path, work, undefined);
				if (isSessionStoreOutage(work)) throw refusal;
				throw refusal;
			}
			case 18:
				throw SqlDriverError.of(work);
			case 19:
				throw this.#alterRefusal([path], work);
			case 20:
				throw this.#grantsRefusal(path);
			case 21:
				throw this.#unmeasured(path);
			default: {
				const { promise, resolve, reject } = Promise.withResolvers<void>();
				work.then(resolve, err => reject(err));
				if (kind < 0) reject(new StoreError("a negative kind"));
				return promise;
			}
		}
	}

	built(): unknown[] {
		logger.warn("SqlSessionStorage could not close a connection");
		return [
			new Map(),
			new Set(),
			new WeakMap(),
			new WeakSet(),
			new RegExp("x"),
			new TextDecoder(),
			new Uint8Array(1),
			new Uint32Array(1),
			new Bun.CryptoHasher("sha256"),
			new Bun.SHA256(),
			new DataView(new Uint8Array(1).buffer),
			new ConcatSink(),
			new Tier("blobs"),
			new Storage(),
		];
	}
}

/**
 * A held error: the last failure of each queued blob, a StoreError, set by the passes that tried it and thrown again by
 * `land` alone (HELD_ERRORS), the map's other uses through `get`, `set`, `has`, `delete` and `clear`.
 */
class SqlBlobTier {
	readonly #failed = new Map<string, StoreError>();

	async land(hashes: readonly string[]): Promise<void> {
		for (const hash of hashes) {
			if (!this.#failed.has(hash)) continue;
			throw this.#failed.get(hash) ?? new StoreError(`session image ${hash} is still queued`);
		}
	}

	async landQueued(hashes: readonly string[], err: unknown): Promise<void> {
		const failure = (hash: string, cause: unknown, why = "") =>
			new StoreError(`session image ${hash} did not land${why}`, undefined, { cause });
		for (const hash of hashes) {
			this.#failed.set(hash, failure(hash, err));
			const failed = failure(hash, err, ", again");
			this.#failed.set(hash, failed);
			this.#failed.set(hash, new StoreError("a write was refused"));
			this.#failed.set(hash, blobRefusal(hash));
		}
		this.#failed.delete(hashes[0] ?? "");
		this.#failed.clear();
	}
}

/** A function of the file each of whose returns is a StoreError, so a value it returns may be held. */
function blobRefusal(hash: string): StoreError {
	if (hash === "") return new StoreError("a blob of no hash was refused");
	return new StoreError(`blob ${hash} was refused`);
}

/**
 * The client boundary (CLIENT_BOUNDARY), each declaration reading only what its entry allows: the engine's own
 * `Reflect` members taken at load, `Float16Array` read off the global object, engine assertions that throw a plain
 * Error, a byte view copied in a kind looked up, and the one place a client's error enters the store, held.
 */
const reflectGet = Reflect.get;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const float16Kind: unknown = Reflect.get(globalThis, "Float16Array");
const byteViewKinds = new Map<string, Uint8ArrayConstructor>([["Uint8Array", Uint8Array]]);

function slotReader(prototype: object, key: PropertyKey): (view: unknown) => unknown {
	const read = Object.getOwnPropertyDescriptor(prototype, key)?.get;
	if (read === undefined) throw new Error(`this engine has no ${String(key)} getter for a byte view`);
	return (view: unknown) => reflectApply(read, view, []);
}

function slotProbe(prototype: object, key: PropertyKey): (...args: unknown[]) => unknown {
	const probe: unknown = Object.getOwnPropertyDescriptor(prototype, key)?.value;
	if (typeof probe !== "function") throw new Error(`this engine has no ${String(key)} for a byte view`);
	return probe as (...args: unknown[]) => unknown;
}

function byteViewCopy(view: Uint8Array, typed: boolean): ArrayBufferView {
	if (view.byteLength === 0) throw new Error("a client's byte view is out of bounds");
	const kind = typed ? byteViewKinds.get(String(slotReader(view, Symbol.toStringTag)(view))) : undefined;
	if (kind !== undefined) return new kind(view.buffer, 0, view.byteLength);
	return new DataView(view.buffer, 0, view.byteLength);
}

function columnRefused(what: string, column: string): never {
	const refusal = `${what}: ${column}`;
	throw new StoreError(refusal, undefined, { cause: SqlDriverError.of(new Error(refusal)) });
}

function heldErrorsClient(client: { options: object; then: unknown }): Promise<unknown> {
	const held = (err: unknown) => SqlDriverError.of(err);
	const options = new Proxy({}, { get: (_target, key) => reflectGet(client.options, key) });
	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	if (reflectOwnKeys(options).length > MAX_SESSION_HEADER_NESTING) throw new Error("a client's value nests too deep");
	try {
		// The client's `then` is handed the promise's own `reject`, as the engine would hand it.
		reflectApply(reflectGet(client, "then") as never, client, [resolve, reject]);
	} catch (err) {
		reject(held(err));
	}
	return promise;
}

export const boundary = [float16Kind, slotProbe, byteViewCopy, columnRefused, heldErrorsClient, SqlBlobTier];

/**
 * Each listed name read (through a namespace import by a dot or a static key, a type read of the namespace too), the
 * process's listed member, an abort whose reason is a StoreError, and promise members named by static keys.
 */
export async function listedForms(
	controller: AbortController,
	update: SessionTitleUpdate,
	row: ZzSessionRow,
	lock: FileLockHandle,
	stats: fs.Stats,
): Promise<unknown[]> {
	controller.abort(new StoreError("an abort whose reason is the store's error"));
	const method = "reject";
	const { ["resolve"]: settle, promise } = Promise.withResolvers<void>();
	settle();
	await promise;
	return [
		randomBytes,
		fs.closeSync,
		fs.openSync,
		fs["statSync"],
		os.hostname,
		path.join,
		path.resolve,
		getBlobsDir,
		isEnoent,
		postmortem,
		Snowflake,
		asError,
		digestStream,
		BLOB_PREFIX,
		canonicalSessionIdPrefixEnd,
		isCanonicalSessionIdPrefix,
		MAX_SESSION_HEADER_NESTING,
		MAX_STORED_SESSION_ID_CHARS,
		sessionHeaderIdInPrefix,
		sessionIdRowKey,
		sessionLeaseId,
		storedSessionHeader,
		storedSessionId,
		tryAcquireSessionLease,
		SESSION_TITLE_SLOT_BYTES,
		SESSION_TITLE_SLOT_ENTRY_TYPE,
		CANONICAL_SESSION_ID_RE,
		decodeSpendSummary,
		encodeSpendSummary,
		STALE_STAGING_MS,
		utf8PartEnd,
		utf8Parts,
		PG_CONDITIONAL_PARAMETERS,
		PG_REPAIR_RETRIES,
		pgOpening,
		driverText,
		isSessionStoreOutage,
		readClientArray,
		process.pid,
		update,
		row,
		lock,
		stats,
		Promise[method](new StoreError("a rejection through a const key")),
		Promise[`resolve`](1),
	];
}
