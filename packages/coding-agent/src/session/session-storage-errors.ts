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
 * A strict claim (`SessionAcquireOptions.strict`) whose holding could not be verified: the claim statement failed, or
 * the SQLite session lock could not be taken. A claim that is not strict counts as held and guards nothing then; a
 * strict one refuses instead.
 */
export class SessionClaimUnverifiedError extends Error {
	readonly sessionId: string;

	constructor(sessionId: string, cause: unknown) {
		super(
			`Could not verify the claim of session ${sessionId}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{
				cause,
			},
		);
		this.name = "SessionClaimUnverifiedError";
		this.sessionId = sessionId;
	}
}

/**
 * A write of a SQL store that takes part in project moves whose key no claim registration of this store names, and
 * whose session row was not there (or was gone when the write locked it): the write sent nothing. `sessionRow` is the
 * row the key belongs to, the key itself for a top-level key.
 */
export class SessionWriteUnadmittedError extends Error {
	readonly path: string;
	readonly sessionRow: string;

	constructor(path: string, sessionRow: string) {
		super(
			path === sessionRow
				? `Cannot write ${path}: no claim of this process names it and it is not in the store`
				: `Cannot write ${path}: no claim of this process names its session ${sessionRow}, which is not in the store`,
		);
		this.name = "SessionWriteUnadmittedError";
		this.path = path;
		this.sessionRow = sessionRow;
	}
}

/**
 * The omp daemon that coordinates project moves could not be reached, or did not answer, for a step a SQL store that
 * takes part in moves cannot take without it (enrolling a claim, reserving a rename): the write sent nothing.
 */
export class SessionDaemonUnavailableError extends Error {
	constructor(detail: string, options?: ErrorOptions) {
		super(`The omp daemon is not available: ${detail}`, options);
		this.name = "SessionDaemonUnavailableError";
	}
}
