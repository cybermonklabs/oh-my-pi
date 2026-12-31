import { type HeldFileKind, heldFileKind, heldFileMutation } from "@oh-my-pi/pi-natives/sqlite-locks";

export type GuardFileKind = `${HeldFileKind}`;

interface GuardErrorFields {
	readonly code: string;
	readonly path: string;
	readonly kind?: GuardFileKind;
	readonly databasePath?: string;
	readonly reason?: string;
	readonly errno?: number;
}

type GuardDiagnostic = Pick<GuardErrorFields, "databasePath" | "reason" | "errno">;
const guardFields = Symbol("SQLite guard fields");

export class HeldFileError extends Error implements GuardErrorFields {
	readonly code: string;
	readonly path: string;
	readonly kind?: GuardFileKind;
	readonly databasePath?: string;
	readonly reason?: string;
	readonly errno?: number;

	constructor(message: string, fields: GuardErrorFields, options?: ErrorOptions) {
		super(message, options);
		this.name = new.target.name;
		this.code = fields.code;
		this.path = fields.path;
		this.kind = fields.kind;
		this.databasePath = fields.databasePath;
		this.reason = fields.reason;
		this.errno = fields.errno;
	}
}

export function isGuardError(error: unknown): error is Error & GuardErrorFields {
	return error instanceof HeldFileError || (error instanceof Error && guardFields in error);
}

/** Preserve the original cause and, when present, the first guard refusal's fields. */
export function keepGuardFields<E extends Error>(wrapper: E, cause: unknown, ...related: unknown[]): E {
	Object.defineProperty(wrapper, "cause", { value: cause, writable: true, configurable: true });
	const guard = isGuardError(cause) ? cause : related.find(isGuardError);
	if (guard) {
		const { code, path, kind, databasePath, reason, errno } = guard;
		Object.assign(wrapper, { code, path, kind, databasePath, reason, errno, [guardFields]: true });
	}
	return wrapper;
}

export class HeldFileProbeDeniedError extends HeldFileError {
	constructor(path: string, diagnostic: GuardDiagnostic = {}) {
		super(`Cannot check locks: permission denied ('${path}')`, {
			...diagnostic,
			code: "EACCES",
			path,
			kind: "probe-denied",
		});
	}
}

export class HeldFileBusyError extends HeldFileError {
	constructor(path: string, kind: GuardFileKind, diagnostic: GuardDiagnostic = {}) {
		const { databasePath, reason } = diagnostic;
		const message =
			kind === "unknown"
				? reason === "unreadable-hard-link"
					? `Cannot check '${path}' for SQLite data. The nonempty file has multiple hard links and cannot be read.`
					: `Cannot check locks on '${path}': safe access could not be established`
				: databasePath
					? `EBUSY: '${databasePath}' is held open by a SQLite connection; overwriting '${path}' would damage it`
					: `EBUSY: '${path}' is held open by ${kind === "locked" ? "a file lock" : "a SQLite connection"}`;
		super(message, { ...diagnostic, code: "EBUSY", path, kind });
	}
}

/** Refuse a file mutation when a lock is held or the guard cannot determine safety. */
export function assertNotHeldOpen(filePath: string): void {
	const refusal = heldFileMutation(filePath);
	if (!refusal) return;
	const { kind, ...diagnostic } = refusal;
	if (kind === "probe-denied") throw new HeldFileProbeDeniedError(filePath, diagnostic);
	if (kind === "unguarded-sqlite") throw new HeldSqliteRawReadError(filePath, kind, diagnostic);
	throw new HeldFileBusyError(filePath, kind, diagnostic);
}

export class HeldSqliteRawReadError extends HeldFileError {
	constructor(path: string, kind: GuardFileKind = "unguarded-sqlite", diagnostic: GuardDiagnostic = {}) {
		const probeDenied = kind === "probe-denied";
		const message =
			probeDenied || kind === "unknown"
				? `Cannot read '${path}': cannot check its SQLite locks`
				: kind === "unguarded-sqlite"
					? `EBUSY: '${path}' is held open by this process outside the SQLite lock guard. Close it first.`
					: `EBUSY: '${path}' may be held open by this process outside the SQLite lock guard. Close any unguarded connection before retrying.`;
		super(message, { ...diagnostic, code: probeDenied ? "EACCES" : "EBUSY", path, kind });
	}
}

/** Refuse reads whose open and close could release our own POSIX SQLite locks. */
export function assertSqliteRawReadSafe(filePath: string): void {
	const kind = heldFileKind(filePath, true);
	if (kind) throw new HeldSqliteRawReadError(filePath, kind);
}
