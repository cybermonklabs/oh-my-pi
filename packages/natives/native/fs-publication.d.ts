/**
 * Lazily loading forms of `renameNoReplace` and `renameExchange` in `index.d.ts`: the addon loads
 * on the first call instead of at import.
 */

/** What `renameNoReplace` did. Nothing moved unless it says `"moved"`. */
export type RenameNoReplaceOutcome = "moved" | "occupied" | "unsupported";

/** What `renameNoReplace` resolves to. */
export interface RenameNoReplaceResult {
	outcome: RenameNoReplaceOutcome;
	/**
	 * For `"unsupported"` only: the type of the filesystem holding `destination`'s directory, from the
	 * mount table or else as its `statfs` magic number, when it can be read.
	 */
	filesystem?: string;
}

/**
 * Move `source` to `destination` in one rename that never replaces an existing entry.
 *
 * Resolves `"moved"` when `source` now lives at `destination`, and `"occupied"` when anything
 * already occupied `destination`: a file, a directory (empty or not) or a symlink (dangling or
 * not). Resolves `"unsupported"`, naming the filesystem, when Linux answers `ENOSYS` (kernel before
 * 3.15) or `EINVAL` (a filesystem without `RENAME_NOREPLACE`; the observed 9p mount answers so
 * for free and occupied names alike). `EINVAL` also refuses a directory moved into its own
 * subtree, which an ordinary rename refuses the same way. `source` is then left where it was.
 * Every other failure rejects with the operating system's error, including a move to another
 * filesystem, a permission failure and, on macOS, a volume without `RENAME_EXCL`; it never copies
 * and never falls back to a replacing rename. An addon that cannot load, or predates this export,
 * also rejects.
 *
 * Linux uses `renameat2` with `RENAME_NOREPLACE` (kernel 3.15 or later), macOS `renamex_np` with
 * `RENAME_EXCL`, and Windows `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` or
 * `MOVEFILE_COPY_ALLOWED`. Other operating systems reject as unsupported. The rename runs on the
 * libuv thread pool, not the JavaScript thread.
 */
export declare function renameNoReplace(source: string, destination: string): Promise<RenameNoReplaceResult>;

/** What `renameExchange` did. Nothing moved unless it says `"exchanged"`. */
export type RenameExchangeOutcome = "exchanged" | "unsupported";

/** What `renameExchange` resolves to. */
export interface RenameExchangeResult {
	outcome: RenameExchangeOutcome;
	/**
	 * For `"unsupported"` on Linux only: the type of the filesystem holding `destination`'s
	 * directory, from the mount table or else as its `statfs` magic number, when it can be read.
	 */
	filesystem?: string;
}

/**
 * Trade the entries at `source` and `destination` in one step: afterwards `source` names what
 * `destination` named and the reverse. Both must exist; either may be a file, a directory or a
 * symlink, and a symlink is traded itself, not followed. A reader of either name finds an entry
 * there at every moment.
 *
 * Resolves `"exchanged"` when the names traded, and `"unsupported"` when this system cannot do it
 * in one step: an operating system other than Linux, a Linux kernel before 3.15 (`ENOSYS`), or a
 * filesystem without `RENAME_EXCHANGE` (`EINVAL`, `EOPNOTSUPP`). Nothing moves then. Every other
 * failure rejects with the operating system's error, including a missing name, another
 * filesystem and a permission failure. An addon that cannot load, or predates this export, also
 * rejects.
 *
 * Linux uses `renameat2` with `RENAME_EXCHANGE`. The call runs on the libuv thread pool, not the
 * JavaScript thread.
 */
export declare function renameExchange(source: string, destination: string): Promise<RenameExchangeResult>;
