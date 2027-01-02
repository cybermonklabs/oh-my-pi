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
 * A session-storage configuration the process refuses to start with, or a store opened on its first use that
 * refuses as a start-up would. It lives here, not in `./session-storage-config`, so the session storage thread
 * names it (and rebuilds it by name, `./storage-thread-errors`) without loading the configuration's module graph.
 */
export class SessionStorageConfigError extends Error {
	/** A guard refusal's code and path, which the refusal keeps (`keepGuardFields`). */
	declare readonly code?: string;
	declare readonly path?: string;

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SessionStorageConfigError";
	}
}
