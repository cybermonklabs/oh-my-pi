// Each form the store may throw or build, which omp/sql-store-error lists, at least once: a mutant that drops a list
// entry or an allowance turns this tree red.
import { ConcatSink, logger } from "@oh-my-pi/pi-utils";
import { IndexedSessionStorage, SessionAppendBatchRolledBackError } from "./indexed-session-storage";
import {
	SessionLeaseLostError,
	SessionReadConflictError,
	SessionWriteConflictError,
	storeUnavailable,
} from "./session-storage";
import { eexist, enoent } from "./session-storage-errors";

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
