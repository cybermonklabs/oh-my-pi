/**
 * The session store's error classes, rebuilt by name on whichever thread receives them over a storage link, so
 * `instanceof` checks (write conflicts, lost leases, rolled-back batches) and their typed fields (`path`,
 * `expectedSize`, `sessionId`, ...) survive the hop. `RpcLink` copies an error's own fields and its `cause`; this
 * gives the rebuilt error its class. Imported for its effect by both ends of a storage link.
 *
 * The store's open answers outside a link, in one raw message ({@link ThreadErrorCopy}), so
 * {@link describeThreadError} and {@link reviveThreadError} do the same for it: main reads the driver's class and
 * its fields off that error to tell a server that refuses for now from one that will keep refusing
 * (`./session-storage-config`, `serverSqlState`).
 */
import { SQL } from "bun";
import { registerRpcError } from "../thread/rpc";
import { SessionAppendBatchRolledBackError, SessionScanReportedError } from "./indexed-session-storage";
import { SessionHistoryNotLoadedError } from "./session-history-error";
import { SessionIndexScopeError, SessionStorageConfigError } from "./session-storage-errors";
import {
	SessionLeaseLostError,
	SessionLockError,
	SessionReadConflictError,
	SessionWriteConflictError,
} from "./session-storage";
import { SessionRenameRaceError } from "./sql-session-storage";

type ErrorClass = abstract new (...args: never[]) => Error;

/** Register `errorClass` under `name`: the rebuilt error is an instance of it, with the sender's message and name. */
function register(name: string, errorClass: ErrorClass): void {
	registerRpcError(name, message => rebuild(errorClass, name, message));
}

/**
 * An error of `errorClass` with `name` and `message`. It is a real `Error` whose prototype is the class's: an
 * object made from the prototype alone is not an error to a receiver that asks (`Object.prototype.toString`,
 * `util.types.isError`), and such a receiver wraps it as text instead of reading its fields.
 */
function rebuild(errorClass: ErrorClass | undefined, name: string, message: string): Error {
	const error = new Error(message);
	if (errorClass) Object.setPrototypeOf(error, errorClass.prototype);
	Object.defineProperty(error, "name", { value: name, writable: true, configurable: true });
	return error;
}

/**
 * The classes both ends rebuild by name: the store's own, and the driver's refusals. A caller tells a server that
 * refuses for now from one that keeps refusing by the SQLSTATE, which Bun keeps as `errno` on PostgreSQL and
 * `sqlState` on MySQL and reads back only through the class (`./session-storage-config` `serverSqlState`); the
 * fields themselves cross as the error's own fields. A driver class this Bun does not export is one neither end
 * can name.
 */
const STORE_ERROR_CLASSES = new Map<string, ErrorClass>();
for (const [name, errorClass] of [
	["SessionWriteConflictError", SessionWriteConflictError],
	["SessionReadConflictError", SessionReadConflictError],
	["SessionLockError", SessionLockError],
	["SessionLeaseLostError", SessionLeaseLostError],
	["SessionAppendBatchRolledBackError", SessionAppendBatchRolledBackError],
	// A whole-store drain's (or a scan's) several failures, each with its key in `failures`.
	["SessionScanReportedError", SessionScanReportedError],
	["SessionIndexScopeError", SessionIndexScopeError],
	["SessionRenameRaceError", SessionRenameRaceError],
	["SessionHistoryNotLoadedError", SessionHistoryNotLoadedError],
	// A store opened on its first use refuses with the configuration's error, as main's own store does.
	["SessionStorageConfigError", SessionStorageConfigError],
	["PostgresError", SQL.PostgresError],
	["MySQLError", SQL.MySQLError],
] as [string, ErrorClass | undefined][]) {
	if (typeof errorClass !== "function") continue;
	STORE_ERROR_CLASSES.set(name, errorClass);
	register(name, errorClass);
}

/**
 * A copy of an error that crosses the thread boundary outside a storage link: its class, its name and message, and
 * the fields the receiver reads from it.
 */
export interface ThreadErrorCopy {
	/** The class {@link reviveThreadError} rebuilds it as, when it is one both ends know. */
	readonly kind?: string;
	readonly name: string;
	readonly message: string;
	/** Its own data fields and the driver's, each a primitive (a live handle cannot cross, and no DSN does). */
	readonly fields: Readonly<Record<string, string | number | boolean | null>>;
	readonly cause?: ThreadErrorCopy;
}

/**
 * Fields a driver answers that no own-property scan finds (a driver keeps them on its class), read by name:
 * `code` names the refusal's kind and the SQLSTATE beside it tells one refusal from another.
 */
const DRIVER_FIELDS = ["code", "errno", "sqlState", "severity", "detail", "hint", "constraint", "routine"] as const;

/** How deep a cause chain a copy keeps. */
const MAX_CAUSE_DEPTH = 4;

/** `err` as a copy that crosses a `postMessage`: see {@link ThreadErrorCopy}. */
export function describeThreadError(err: unknown, depth = 0): ThreadErrorCopy {
	const error = err instanceof Error ? err : new Error(String(err));
	const fields: Record<string, string | number | boolean | null> = {};
	for (const key of [...Object.getOwnPropertyNames(error), ...DRIVER_FIELDS]) {
		if (key === "name" || key === "message" || key === "stack" || key === "cause") continue;
		let value: unknown;
		try {
			value = Reflect.get(error, key);
		} catch {
			continue;
		}
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
			fields[key] = value;
		}
	}
	let kind: string | undefined;
	for (const [name, errorClass] of STORE_ERROR_CLASSES) {
		if (error instanceof errorClass) {
			kind = name;
			break;
		}
	}
	const cause =
		depth < MAX_CAUSE_DEPTH && error.cause !== undefined ? describeThreadError(error.cause, depth + 1) : undefined;
	return { kind, name: error.name, message: error.message, fields, cause };
}

/** The error a {@link ThreadErrorCopy} stands for: its class when both ends know it, with its fields and its cause. */
export function reviveThreadError(copy: ThreadErrorCopy): Error {
	const errorClass = copy.kind === undefined ? undefined : STORE_ERROR_CLASSES.get(copy.kind);
	const error = rebuild(errorClass, copy.name, copy.message);
	for (const [key, value] of Object.entries(copy.fields)) define(error, key, value);
	if (copy.cause !== undefined) define(error, "cause", reviveThreadError(copy.cause));
	return error;
}

/** Set `key` on a rebuilt error, over a class's own accessor; a field a class will not take is dropped. */
function define(error: Error, key: string, value: unknown): void {
	try {
		Object.defineProperty(error, key, { value, writable: true, configurable: true });
	} catch {
		// Non-configurable on the rebuilt class: it answers its own.
	}
}
