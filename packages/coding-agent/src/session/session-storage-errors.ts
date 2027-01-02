/** Node-shaped `ENOENT` error for a missing path in an indexed session storage backend. */
export function enoent(p: string): NodeJS.ErrnoException {
	const err = new Error(`ENOENT: no such file, '${p}'`) as NodeJS.ErrnoException;
	err.code = "ENOENT";
	err.errno = -2;
	err.path = p;
	err.syscall = "open";
	return err;
}

/** Node-shaped `EEXIST` error for a destination path a refusing rename found taken. */
export function eexist(p: string): NodeJS.ErrnoException {
	const err = new Error(`EEXIST: file already exists, rename to '${p}'`) as NodeJS.ErrnoException;
	err.code = "EEXIST";
	err.errno = -17;
	err.path = p;
	err.syscall = "rename";
	return err;
}

/** Node-shaped `ENOTDIR` error for a regular file where a directory component is required. */
export function enotdir(p: string): NodeJS.ErrnoException {
	const err = new Error(`ENOTDIR: not a directory, open '${p}'`) as NodeJS.ErrnoException;
	err.code = "ENOTDIR";
	err.errno = -20;
	err.path = p;
	err.syscall = "open";
	return err;
}

/**
 * A synchronous call of an indexed session storage on a path or directory it
 * has not loaded (see `IndexedSessionStorage.refresh` with a scope): the
 * storage cannot tell whether the path exists, so it refuses rather than
 * answer "absent", an answer a caller could act on by overwriting a stored
 * file. `path` is the path or directory named, `undefined` for a call that
 * needs every path the store holds (`listAllSync`).
 */
export class SessionIndexScopeError extends Error {
	readonly path: string | undefined;

	constructor(path: string | undefined) {
		super(
			path === undefined
				? "Session storage has not loaded every path it holds: refresh it without a scope first"
				: `Session storage has not loaded ${path}: refresh it with that path or its directory first`,
		);
		this.name = "SessionIndexScopeError";
		this.path = path;
	}
}

/**
 * A synchronous answer, or `exists`, of an indexed session storage that takes receipts, for a key whose index entry
 * (present or absent) is unconfirmed (CHAIN9 section 5): a write of it ended replayed, void after its attempt was sent,
 * or unknown, so the store may hold another size or another presence than the index. The storage refuses rather than
 * answer a value a caller could act on as confirmed; a caller that needs one awaits `reconcile([path])`
 * (`SessionStorage.reconcile`), which installs a current read once no request of the key is ambiguous.
 */
export class SessionIndexUnconfirmedError extends Error {
	readonly path: string;

	constructor(path: string) {
		super(
			`Session storage cannot confirm ${path}: a write of it has an outcome the index has not read back; reconcile it first`,
		);
		this.name = "SessionIndexUnconfirmedError";
		this.path = path;
	}
}

/**
 * The property a drain-tracked write's own error carries once that write failed: the session path it wrote (the
 * paths, joined, of one that wrote several). The error keeps its own type and message, so a caller that tells
 * failures apart by type still can; whatever reports such a failure to a person or the log names that path, with
 * {@link failedWritePaths} or {@link namingFailedWrites}. A drain is often the only place such a failure surfaces
 * (a synchronous write has no caller of its own to reject), and it names no path of its own.
 */
const FAILED_WRITE_PATH = "sessionWritePath";

/** Mark `error` as the failure of a write of `paths`. A mark already there, of the write that failed first, stays. */
export function markFailedWrite(error: Error, paths: readonly string[]): void {
	if (paths.length === 0 || Object.hasOwn(error, FAILED_WRITE_PATH)) return;
	try {
		Object.defineProperty(error, FAILED_WRITE_PATH, {
			value: paths.join(", "),
			enumerable: true,
			configurable: true,
			writable: true,
		});
	} catch {
		// An error that takes no property (a frozen one) keeps no mark, and its reports name no path.
	}
}

/**
 * The session paths of the failed writes `error` holds: its own mark, then those of the errors it aggregates (a
 * `SessionPersistenceIndeterminateError` holds the repair's failures) or wraps as its cause.
 */
export function failedWritePaths(error: unknown): string[] {
	const seen = new Set<unknown>();
	const paths = new Set<string>();
	const visit = (candidate: unknown): void => {
		if (!(candidate instanceof Error) || seen.has(candidate)) return;
		seen.add(candidate);
		const own = FAILED_WRITE_PATH in candidate ? candidate[FAILED_WRITE_PATH] : undefined;
		if (typeof own === "string") paths.add(own);
		if (candidate instanceof AggregateError) for (const inner of candidate.errors as unknown[]) visit(inner);
		visit(candidate.cause);
	};
	visit(error);
	return [...paths];
}

/**
 * `text`, a report of `error`, with the session path of each failed write `error` holds that `text` does not name
 * already; `show` is how the report writes a path (shortened, for one).
 */
export function namingFailedWrites(
	text: string,
	error: unknown,
	show: (path: string) => string = path => path,
): string {
	const missing = failedWritePaths(error).filter(path => !text.includes(path) && !text.includes(show(path)));
	return missing.length === 0 ? text : `${text} (session file ${missing.map(show).join(", ")})`;
}
