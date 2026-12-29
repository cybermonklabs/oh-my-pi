/**
 * Refuses overwriting a locked SQLite file or a locked file held by this process.
 *
 * Writing over a live `agent.db` or its `-shm` destroys the store (a truncated
 * `-shm` also faults the connection's memory map), so tools that write
 * agent-chosen paths check here first.
 */
import { heldFileKind, heldFileMutation } from "@oh-my-pi/pi-natives/sqlite-locks";

/** The current process does not have permission to inspect the target for locks. */
export class HeldFileProbeDeniedError extends Error {
	readonly code = "EACCES";

	constructor(path: string) {
		super(`Cannot check locks: permission denied ('${path}')`);
	}
}

/**
 * Throws `EBUSY` for a SQLite database or WAL-index held here or by a peer,
 * or another locked file held here. Always passes outside Linux.
 */
export function assertNotHeldOpen(filePath: string): void {
	const refusal = heldFileMutation(filePath);
	if (!refusal) return;
	const { kind, databasePath } = refusal;
	if (kind === "probe-denied") throw new HeldFileProbeDeniedError(filePath);
	if (kind === "unguarded-sqlite") throw new HeldSqliteRawReadError(filePath);
	const holder = kind === "locked" ? "a file lock" : "a SQLite connection";
	const message = databasePath
		? `EBUSY: '${databasePath}' is held open by a SQLite connection; overwriting '${filePath}' would damage it`
		: `EBUSY: '${filePath}' is held open by ${holder}; overwriting it would destroy it`;
	throw Object.assign(new Error(message), { code: "EBUSY", path: filePath });
}

export class HeldSqliteRawReadError extends Error {
	readonly code: "EACCES" | "EBUSY";

	constructor(path: string, kind: "probe-denied" | "locked" | "unguarded-sqlite" = "unguarded-sqlite") {
		const probeDenied = kind === "probe-denied";
		super(
			probeDenied
				? `Cannot read '${path}': cannot check its SQLite locks`
				: kind === "locked"
					? `EBUSY: '${path}' may be held open by this process outside the SQLite lock guard. Close any unguarded connection before retrying.`
					: `EBUSY: '${path}' is held open by this process outside the SQLite lock guard. Close it first.`,
		);
		this.code = probeDenied ? "EACCES" : "EBUSY";
	}
}

/** Refuse reads whose open and close could release our own POSIX SQLite locks. */
export function assertSqliteRawReadSafe(filePath: string): void {
	const kind = heldFileKind(filePath, true);
	if (!kind) return;
	throw new HeldSqliteRawReadError(filePath, kind === "probe-denied" || kind === "locked" ? kind : "unguarded-sqlite");
}
