import type { HeldFileKind, HeldFileMutation } from "./index.js";

/**
 * Lazily loading forms of the SQLite lock exports in `index.d.ts`: the addon
 * loads on the first call instead of at import.
 */

/** Moves this process's SQLite record locks onto open-file-description locks; `false` when unavailable. */
export declare function installSqliteLockShim(): boolean;

/** Installs the shim and disables POSIX fallback; `false` when unavailable. */
export declare function ensureSqliteOfdLocks(): boolean;

/** With `rawRead`, reports only a local SQLite file unsafe to read via a new descriptor. */
export declare function heldFileKind(path: string, rawRead?: boolean): HeldFileKind | null;

/** Reports a mutation refusal and the sidecar database when the addon can identify it. */
export declare function heldFileMutation(path: string): HeldFileMutation | null;
