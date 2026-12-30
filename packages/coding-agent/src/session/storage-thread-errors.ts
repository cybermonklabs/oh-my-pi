/**
 * The session store's error classes, rebuilt by name on whichever thread receives them over a storage link, so
 * `instanceof` checks (write conflicts, lost leases, rolled-back batches) and their typed fields (`path`,
 * `expectedSize`, `sessionId`, ...) survive the hop. `RpcLink` copies an error's own fields and its `cause`; this
 * gives the rebuilt error its class. Imported for its effect by both ends of a storage link.
 *
 * The store's open answers outside a link, in one raw message ({@link ThreadErrorCopy}), so
 * {@link describeThreadError} and {@link reviveThreadError} do the same for it: main reads the driver's class and
 * its fields off that error to tell a server that refuses for now from one that will keep refusing
 * (`./session-storage`, `driverLabels`, which names the refusal's code, SQLSTATE and error number).
 */
import { SQL } from "bun";
import { registerRpcError } from "../thread/rpc";
import { SessionAppendBatchRolledBackError, SessionScanReportedError } from "./indexed-session-storage";
import { SessionHistoryNotLoadedError } from "./session-history-error";
import { SessionIndexScopeError, SessionStorageConfigError } from "./session-storage-errors";
import {
	driverText,
	isHeldClientError,
	SessionLeaseLostError,
	SessionLockError,
	SessionReadConflictError,
	SessionWriteConflictError,
	SqlDriverError,
} from "./session-storage";
import { SessionRenameRaceError, StoreError } from "./sql-session-storage";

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
 * `sqlState` on MySQL and which a refusal names through `driverLabels` (`./session-storage`); the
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
// The store's own refusal keeps its class in a copy alone ({@link describeThreadError}), where it is the client's
// error a held error keeps: an open refusal holds the store's refusal, with the server's error held under that in
// turn (`sessionOpenFailure`). Last, so a class that extends it is found first; a storage link rebuilds it as it
// always did.
STORE_ERROR_CLASSES.set("StoreError", StoreError);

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
	/**
	 * For a held client error alone (see {@link SqlDriverError}): a copy of the error it holds, which the receiver
	 * revives and puts back where this repository keeps it — under the rebuilt error's `driverError`, which is not
	 * enumerable, so no message, printed error or log line of the rebuilt error holds its words. A copy, not its
	 * text: the class crosses with it, a driver's refusal or the store's own refusal with the server's error held
	 * under that in turn, so a reader on the receiving side finds the server's class and its text where the
	 * sending side's reader found them. The copy of an error that is not held carries none, so a driver's words
	 * cross only inside the boundary that holds them.
	 */
	readonly held?: ThreadErrorCopy;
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
	const held = isHeldClientError(error) ? describeHeld(error, depth) : undefined;
	return { kind, name: error.name, message: error.message, fields, held, cause };
}

/**
 * The error a held client error keeps (`driverError`), as a copy. Past {@link MAX_CAUSE_DEPTH}, or where reading the
 * client's object throws, the copy is its text alone, read as {@link driverText} reads it.
 */
function describeHeld(error: Error, depth: number): ThreadErrorCopy {
	const text = (): ThreadErrorCopy => ({ name: "Error", message: driverText(error), fields: {} });
	if (depth >= MAX_CAUSE_DEPTH) return text();
	try {
		return describeThreadError(Reflect.get(error, "driverError"), depth + 1);
	} catch {
		return text();
	}
}

/** The error a {@link ThreadErrorCopy} stands for: its class when both ends know it, with its fields and its cause. */
export function reviveThreadError(copy: ThreadErrorCopy): Error {
	const errorClass = copy.kind === undefined ? undefined : STORE_ERROR_CLASSES.get(copy.kind);
	const error = copy.held === undefined ? rebuild(errorClass, copy.name, copy.message) : heldAgain(copy, copy.held);
	for (const [key, value] of Object.entries(copy.fields)) define(error, key, value);
	if (copy.cause !== undefined) define(error, "cause", reviveThreadError(copy.cause));
	return error;
}

/**
 * A held client error again, from the copy of one: the error it held is revived from its own copy, with its class,
 * its codes and what it held in turn, and {@link SqlDriverError} holds it as the sender's held error held its own.
 * A reader on this side then finds the driver's class and text by name (`driverError`) where the sending thread's
 * reader found them, `isHeldClientError` answers for it, and no printer of it prints those words.
 */
function heldAgain(copy: ThreadErrorCopy, heldCopy: ThreadErrorCopy): Error {
	const held = new SqlDriverError(reviveThreadError(heldCopy));
	// The sender's own message, in case this thread's labels read the stand-in's codes differently.
	if (held.message !== copy.message) define(held, "message", copy.message);
	return held;
}

/** Set `key` on a rebuilt error, over a class's own accessor; a field a class will not take is dropped. */
function define(error: Error, key: string, value: unknown): void {
	try {
		Object.defineProperty(error, key, { value, writable: true, configurable: true });
	} catch {
		// Non-configurable on the rebuilt class: it answers its own.
	}
}
