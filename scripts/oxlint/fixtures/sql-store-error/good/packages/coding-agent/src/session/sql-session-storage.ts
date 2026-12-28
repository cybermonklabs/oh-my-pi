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
import { BLOB_PREFIX } from "./blob-store";
import { IndexedSessionStorage, SessionAppendBatchRolledBackError } from "./indexed-session-storage";
import {
	canonicalSessionIdPrefixEnd,
	isCanonicalSessionIdPrefix,
	MAX_SESSION_HEADER_NESTING,
	MAX_STORED_SESSION_ID_CHARS,
	SessionLeaseLostError,
	SessionReadConflictError,
	SessionWriteConflictError,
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
			new ConcatSink(),
			new Tier("blobs"),
			new Storage(),
		];
	}
}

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
		process.pid,
		update,
		row,
		lock,
		stats,
		Promise[method](new StoreError("a rejection through a const key")),
		Promise[`resolve`](1),
	];
}
