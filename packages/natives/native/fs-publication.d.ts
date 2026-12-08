/**
 * Lazily loading form of `renameNoReplace` in `index.d.ts`: the addon loads on
 * the first call instead of at import.
 */

/**
 * Move `source` to `destination` in one rename that never replaces an existing entry.
 *
 * Resolves `true` when `source` now lives at `destination`, and `false` when anything already
 * occupied `destination`: a file, a directory (empty or not) or a symlink (dangling or not).
 * `source` is then left where it was. Every other failure rejects with the operating system's
 * error, including a move to another filesystem and a filesystem that cannot refuse an occupied
 * name; it never copies and never falls back to a replacing rename. An addon that cannot load, or
 * predates this export, also rejects.
 *
 * Linux uses `renameat2` with `RENAME_NOREPLACE` (kernel 3.15 or later), macOS `renamex_np` with
 * `RENAME_EXCL`, and Windows `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` or
 * `MOVEFILE_COPY_ALLOWED`. Other operating systems reject as unsupported. The rename runs on the
 * libuv thread pool, not the JavaScript thread.
 */
export declare function renameNoReplace(source: string, destination: string): Promise<boolean>;
