import type { HeldFileKind, HeldFileMutation } from "./index.js";
export type { HeldFileKind, HeldFileMutation } from "./index.js";

/**
 * Lazily loading forms of the SQLite lock exports in `index.d.ts`: the addon
 * loads on the first call instead of at import.
 */

/** Moves this process's SQLite record locks onto open-file-description locks; `false` when unavailable. */
export declare function installSqliteLockShim(): boolean;

/** Installs the shim and disables POSIX fallback; `false` when unavailable. */
export declare function ensureSqliteOfdLocks(): boolean;

/** With `rawRead`, checks for unsafe local locks. `unknown` means safety could not be established. */
export declare function heldFileKind(path: string, rawRead?: boolean): HeldFileKind | null;

/**
 * Reports a mutation refusal, with its probe reason, OS errno, or sidecar database when known.
 * `unreadable-hard-link` means a nonempty file with multiple names could not be read.
 */
export declare function heldFileMutation(path: string): HeldFileMutation | null;
