# Natives Binding Contract (JavaScript/TypeScript Side)

This page defines the public JS/TS boundary between `@oh-my-pi/pi-natives` callers and its N-API addon. The authoritative public root surface is `packages/natives/native/index.d.ts` plus the explicit ESM exports in `native/index.js`; Rust internals not present there are not package API.

## Contract layers

1. `crates/natives/src/**/*.rs` defines `#[napi]` functions, classes, objects, and enums.
2. `bun --cwd=packages/natives run build:bindings` runs napi-rs, installs the host addon and generated `native/index.d.ts`, then runs `gen-enums.ts`.
3. `gen-enums.ts` reads the declarations, rewrites napi-rs `const enum` declarations to runtime-usable declarations, and replaces the marked block in `native/index.js` with explicit class/function exports and literal enum objects.
4. `native/index.js` loads the addon and binds that generated root surface. `DesktopSession` is routed through `desktop-adapter.js`, which returns current classes unchanged and otherwise substitutes an `UnsupportedDesktopSession` class that throws on construction. This defers outdated-addon errors until `new DesktopSession()` without legacy ABI emulation, so non-desktop root imports remain usable.

There is no `NativeBindings` declaration-merging lifecycle or `packages/natives/src/<module>` wrapper convention. The loader checks release identity for install/compiled loads (with a narrow pre-sentinel compatibility exception), not every public symbol; a function export the loaded addon omits is `missingNativeExport(name)` — `undefined` on a current addon, and on a stale workspace addon a throwing stub that names the addon and the rebuild command (`bun run build:native`).

## Public entrypoints

`packages/natives/package.json` exports:

| Entry                            | Public values                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `@oh-my-pi/pi-natives`           | Generated root classes, functions, and enum objects from `native/index.js` / `index.d.ts`. Importing is eager.                  |
| `@oh-my-pi/pi-natives/desktop`   | `createDesktopSession(options): DesktopSession`, `desktopEscapeStops(key): number`, `forgetDesktopEscapeStops(key): void`, `closeDesktopEventTaps(): void`, and `desktopWindowRoster(): DesktopRosterWindow[]`; addon load is deferred until invocation. |
| `@oh-my-pi/pi-natives/clipboard` | `copyToClipboard(text)` and `readImageFromClipboard()` plus the `ClipboardImage` type; addon load is deferred until invocation. |

Five additional public subpaths are lazy:

- `@oh-my-pi/pi-natives/path`: `expandWindowsLongPath(path)` and `getWindowsShortPath(path)`; native loading occurs only on Windows, while other platforms return the input unchanged.
- `@oh-my-pi/pi-natives/vcs`: repository discovery/requirements (`git`, `repo`, `repoForDisplay`, `require`, `requireGit`, `gitInfo`, `jj`, `isPureJj`), clone/detach/patch helpers, VCS error predicates, and `watch`. Native-backed calls load and memoize the addon. `repoForDisplay` prefers Jujutsu on equal-root ties; `repo` retains Git-safe discovery precedence.
- `@oh-my-pi/pi-natives/fs-publication`: `renameNoReplace(source, destination): Promise<RenameNoReplaceResult>`; the addon loads on the first call, not at import. Session archive code uses this subpath so normal session opening does not load the addon just by importing the restore module.
- `@oh-my-pi/pi-natives/natives-dir`: `getNativesDir()`, the one natives directory the addon loader and pi-utils both use ([The natives directory](natives-addon-loader-runtime.md#the-natives-directory) has the rule); `resolveAbsoluteDir(value)`, which reads a directory override as the rule and pi-utils' process-global roots do; and the handoff by which omp gives its answer to a child that is omp: `NATIVES_DIR_HANDOFF_ENV_KEY`, `nativesDirHandoff(env, { parent, dir })`, `nativesDirHandoffDir(value, addressee)` and `startedWithNativesDirHandoff()`. It loads no addon.
- `@oh-my-pi/pi-natives/sqlite-locks`: `installSqliteLockShim()`, `ensureSqliteOfdLocks()`, `heldFileKind(path, rawRead?)`, and `heldFileMutation(path)`. The addon loads on the first call. Both probes return `null` when they find no conflict or run outside Linux. A refusal can be `probe-denied` when permissions prevent inspection or `unknown` when the guard otherwise cannot establish safety. The mutation result includes `databasePath` when it identifies the sidecar's database, `reason` for an inconclusive probe, and `errno` when the operating system supplied one. The reason `unreadable-hard-link` identifies a nonempty file with multiple hard links that the guard could not read to check for SQLite data.

Do not import unexported `native/*` implementation paths from package consumers.

## Exclusive filesystem publication

`renameNoReplace(source, destination): Promise<RenameNoReplaceResult>` attempts one no-replace rename of a prepared file or directory. Its `outcome` is `"moved"` when it moved, `"occupied"` when the operating system reported a destination collision, or `"unsupported"` only when Linux returned `EINVAL` or `ENOSYS`. Nothing moves on either non-success outcome. An occupied destination includes an empty or nonempty directory, a regular file, and a symlink even when its target is missing. The final source entry is moved, not dereferenced. Parent path components retain the operating system's normal path-resolution rules.

| Platform | Operation | Collision mapped to `"occupied"` |
| --- | --- | --- |
| Linux | Raw `renameat2(AT_FDCWD, source, AT_FDCWD, destination, RENAME_NOREPLACE)` syscall | `EEXIST` |
| macOS | `renamex_np(source, destination, RENAME_EXCL)` | `EEXIST` |
| Windows | `MoveFileExW(source, destination, 0)` | `ERROR_ALREADY_EXISTS`, `ERROR_FILE_EXISTS` |

Linux requires kernel 3.15 or later and filesystem support for `RENAME_NOREPLACE`. An old kernel can return `ENOSYS`; an unsupported filesystem can return `EINVAL`, including before checking whether the source or destination exists. `EINVAL` also refuses a directory moved into its own subtree, which an ordinary rename refuses the same way. Only these two Linux errno values produce `"unsupported"`. That result includes optional `filesystem` metadata: the type of the filesystem holding the destination's parent directory, using the existing VFS mount-table lookup or its `statfs` magic number if no name is available. If filesystem lookup fails, the field is absent; it does not change the rename outcome.

All other failures reject, including permissions/sharing failures, cross-filesystem/volume moves, missing sources or parents when the syscall reports them, and unsupported operating systems. `EEXIST` stays a collision rather than an unsupported result. macOS requires volume support for `RENAME_EXCL`; an unsupported volume's `ENOTSUP` still rejects. Windows omits both `MOVEFILE_REPLACE_EXISTING` and `MOVEFILE_COPY_ALLOWED`. Windows paths are passed as UTF-16 to Win32; paths exceeding `MAX_PATH` need the `\\?\` spelling unless the host process opted into long paths. Embedded NULs reject.

The native implementation never copies, removes an occupant, retries with ordinary rename, creates parents, changes permissions/ownership, or syncs file data/directory entries. The caller owns preparation and durability ordering. On Linux it calls `syscall` rather than the glibc `renameat2` wrapper, preserving the addon's glibc 2.17 baseline. `task::blocking` schedules path conversion, the syscall and unsupported-only filesystem lookup on a libuv worker and resolves the result on the JavaScript thread. Native I/O rejections retain the OS error text/number in their message; they do not promise Node-style `errno` or `code` properties. Callers use the explicit result, never OS error-message matching. The lazy wrapper also rejects addon-load failures or missing exports with the existing rebuild diagnostic; it has no fallback for an older addon.

### Archive compatibility on unsupported Linux filesystems

`session-archive.ts` keeps atomic exclusive rename on supporting filesystems. Only an explicit `"unsupported"` result switches directory publication to `mkdir` followed by the existing exclusive-file merge. Before mkdir, it exclusively publishes and syncs a creation record containing the destination path and archived mode, and syncs the record's parent directory. If mkdir reports `EEXIST`, it removes its creation intent and merges into the occupant without replacing it or applying the archived directory mode. Each file is published by an exclusive hard link; existing files keep their newer bytes. There is no check-then-ordinary-rename fallback or replacement-race warning.

Restored transcripts, including GC archive rollback, are staged with exclusive `"wx"` creation in the destination directory and published only after complete gzip validation. Publication uses native `renameNoReplace`; an `"occupied"` result fails with `EEXIST`. Only an explicit `"unsupported"` result uses an exclusive hard link followed by unlinking the stage. Neither route replaces an arriving entry, including a dangling symlink. In the session-open/restore path, a different session arriving during publication is refused as an identity conflict; an arriving same-id session stays readable with an incomplete-recovery notice until a later verified retry. On a filesystem supporting neither no-replace rename nor hard links, publication fails and retains the archive sources, even for a transcript-only restore. There is no replacing-rename fallback.

Unsupported capability is remembered only within one restore and only for the device whose directory publication actually returned `"unsupported"`. Each new target directory's parent device is checked before using that knowledge. Descendants on that device reuse the mkdir/file merge instead of copying an already prepared subtree into another private stage at every depth. A different device still gets its own real exclusive-rename attempt; no global cache or same-filesystem assumption across nested targets is used.

Recovery runs before merge. A creation record deliberately has no inode identity because it is written before mkdir allocates one. If a directory exists at that recorded path on recovery, it receives the archived mode. This also covers the ambiguous case where the process died before mkdir and another process then created the directory: recovery applies the archived mode to that directory too. A directory not named by creation intent is a live entry and keeps its own mode; any temporary owner-write lift still requires a durable original-mode record and identity-checked descriptor operations. Missing or replaced original live inodes remain reported recovery failures, not permission to discard their records or chmod another inode.

Opening a live transcript also retries its retained archive through the same GC lock before the manager adopts the session. A stable session-id record finds recovery after a move; SQL and other non-file storage keys do not inherit filesystem recovery. A readable matching session opens with an archive-recovery notice and a logged warning whenever completion cannot be verified, including explicit archive requests and temporarily unavailable archives. The notice names retained sources and `omp gc --restore <archive path> --apply`; it does not claim completion. An explicit request for archived A refuses a conflicting B at A's destination. A direct request for B opens B without A's notice or lineage and leaves A's recovery record and sources unchanged.

`SessionManager.open` (with or without `throwIfMissing`) and `setSessionFile` share one recovery decision:

| Requested path and evidence | Outcome |
| --- | --- |
| Archive A | Restore, or fail with the original cause and retry command; an occupant B at A's live destination is an identity conflict |
| Live path; no restore record, inspection absent, no paired archive | Ordinary loading: `ENOENT` with `throwIfMissing`, otherwise a new session; `gc.lock` is not acquired |
| Live path; a by-id or legacy record, a pending bound to its paired archive (a moved session whose original path is missing), or an existing paired archive | Restore; a moved session resolves through its pending even while the archive is offline |
| Restore failure, or unknown lookup, inspection or archive access | Open the requested live file as itself only after a readable session-header check and a fresh valid load, and only when it is not durably incomplete; an identity conflict opens B only as B without A's notice or lineage |
| Any other failure | Fail with the original cause and retry command; a failed switch keeps the previous session |

No route writes a new blank session over a missing path that has archive evidence. Unknown record state, including an unrelated invalid pending record, is not absence.

Local recovery uses `<sessions>/.restore/<session-id-key>.jsonl` as its record prefix. The key uses the ownership lease's safe-id/hash naming rule; the real session id is validated separately, and the filename hash is never a content proof. Version-3 pending JSON contains a fresh `restoreId` (one UUID per pending publication), `sessionId`, the relative `archive` path, `archiveDigest`, `initialPath`, `artifactsExpected` and `snapshot: { bytes, digest, headerDigest }`. Only version-3 pending records are read. `archiveDigest` is SHA-256 of the complete strictly inflated archive, including its header. `digest` hashes the exact raw entry-byte prefix of length `bytes` after the physical session-header line. `headerDigest` separately hashes the exact raw header representation, including its whitespace and terminating newline. Only the fixed mutable title slot is excluded. These hashes include message/tool contents, unknown header/entry fields, malformed records, whitespace and newlines; there is no id-only, parsed-JSON, truncating or blob-writing normalization. The current header must retain the bound real session id. A transcript-only restore still needs no metadata write when it verifies and completes without artifact or directory recovery work.

The base snapshot fingerprints the original archived representation. A matching live prefix or complete private inflate establishes its live correspondence. A readable mismatch may retain that same archive-bound expectation for protection, but record presence never verifies live bytes. A writable loader checks the bytes it actually loaded before migrations, blob resolution or replay sanitization; only a matching verified load can extend lineage. During an existing full rewrite of that load, the manager hashes the exact header and entry lines the writer already serialized and durably publishes a chained snapshot record before the replacement can publish. The immutable version-1 snapshot record contains `sessionId`, `restoreId`, `archiveDigest`, `previous` and `snapshot`; its name includes the byte count and SHA-256 of the NUL-separated byte-count/body-digest/header-digest tuple. Title/header/path changes and pre-v3 random-id migration therefore get explicit exact-output lineage rather than an exception to content equality. Ordinary appends and fixed-slot title updates retain the existing snapshot and do not rescan the transcript for recovery metadata. Proof calculation itself writes no blobs or transcript fields. If proof publication fails, a normal rewrite may proceed without extending lineage; sources stay protected and later opens report uncertainty instead of inventing verification.

Proof records (location, snapshot and completion) live in the pending record's generation prefix, `g-<SHA-256 of the by-id key file name>-<restoreId>.jsonl`, never under the bare by-id prefix, so a record can only ever be read by the pending publication that wrote it. Version-1 location records contain `sessionId`, `restoreId`, `archiveDigest` and an absolute `path`, under a SHA-256 path-keyed name in that prefix. A file-backed move holds `gc.lock` and publishes new locations before changing either transcript or artifact paths; nested incomplete sessions receive their relocated locations too. Old and new candidates remain discoverable after a kill. Completion uses a uniquely content-verified candidate, never merely matching entry ids; direct readable-but-unverified candidates keep their notice and every source. Mode/stage/create records are obligations, not proof: they retain their version-1 relative-directory payloads, original inode/mode checks and exclusive publisher under the stable by-id prefix, and are not bound to a generation. Recovery resolves recorded inodes or stages across the named locations. Path-keyed port records are adopted by publishing and syncing their by-id counterparts before identity-checked removal of the old records, not by dropping their obligations.

All recovery records use the existing exclusive staging/link publication, file sync and parent-directory sync. The synchronous rewrite path uses the same protocol before publishing its exact new body; it does not add a lock or general transaction layer. After live content, archive identity, artifact transfer and directory recovery are verified, an immutable version-1 completion marker records `sessionPath`, `restoreId` and `archiveDigest` before source cleanup. Artifact sources are removed before the gzip; pending intent is retired only after source cleanup, then its generation's location/snapshot/completion records. A kill between those two unlinks leaves records that no pending names. They are not a recovery root, a later restore never reads them (a new pending publication has a fresh `restoreId` and so a different prefix, and a record naming another generation is invalid), and the next pending publication retires them unless a mode/stage/create obligation still exists. A kill before commit retains intent and original sources. A kill after commit leaves verified live data and discoverable safe duplicates, including the moved destination, for cleanup retry.

GC obtains one lazy recovery census per locked operation, shared by archive, strip, stale-state retirement, blob and supported compression phases, including compress-only runs. It protects the exact archived gzip/artifact tree, every named live tree, containing sessions and recorded sibling staging directories. A moved transcript in the collab store cannot expire as an ordinary replica while its restore remains incomplete. Unknown or unreadable records are not an empty census. APFS scratch sweeping is deferred while recovery is unresolved; blob reclamation is refused even when an archive mount is unavailable. Rewrite/copy temps outside protected trees keep the existing grace sweep; required recovery records never expire as ordinary temps. Unsupported compression alone performs no mutation and needs no census.

Blob-reference census also checks configured source-root routes before enumeration. A missing never-created tree may be empty, but a present source-root symlink whose target is unavailable, an unreadable configured root, or a file where a directory is required is an incomplete reading, not proof of no references. This also protects legacy archive data with no local recovery record when its configured storage route fails; it does not invent per-session recovery intent from an unrelated archive-probe failure.

Recovery never changes transcript or artifact destinations before publishing required local protection. A failed artifact-source probe remains an error, not an absent tree, and disappearing sources cannot clear existing intent. When local protection cannot be published and leaves no record, an ordinary readable LIVE session opens with the original error/path warning and a fresh snapshot; an explicit archive request still fails. Local inspection distinguishes present, absent and unknown state. If enumeration fails, exact pending-name lookup can still establish presence, including invalid records. A listing failure with no detected record is unknown, not evidence of completion: ordinary LIVE reading logs the original inspection failure, skips optional recovery and refreshes the readable primary. Explicit recovery and GC retain strict unknown-state handling. Damaged gzip data and local-state publication errors remain distinct diagnostics. Known matching-session lineage keeps readable A available with its notice rather than claiming an unavailable archive was verified.

`SessionPersistenceNotice` and its default subscription remain move-only, so collaboration-room and todo mirroring do not mistake an artifact warning for a move. Hosts explicitly opt into `onPersistenceNotice(callback, { includeArchive: true })`, whose wider `SessionStorageNotice` includes the current `archive-recovery` notice. Interactive, print, RPC and ACP hosts surface it using their existing warning/output conventions; ACP waits for its normal client-known-session bootstrap guard. Late eligible subscribers receive the current notice once. Identical retries do not duplicate delivery or logging; successful manager recovery or a successful switch clears the latch, and state rollback restores the previous latch. The archive notice is not a transcript-write durability failure.

Unlike an exclusive subtree rename, the mkdir route can expose a new directory before its contents and final mode are complete. The write-ahead record survives that crash window and repairs its archived mode on retry. File publication still never exposes partial bytes. Records are removed only after their required mode/directory syncs; archived sources remain on restoration failure. Stage cleanup still requires its recorded inode, and neither path guesses ownership of an unrecorded directory or changes the process umask.

The focused `packages/natives/test/fs-publication.test.ts` suite retains strict successful-move and collision assertions and must run on a supporting filesystem. The separate `packages/natives/test/fixtures/fs-publication-unsupported.ts` acceptance fixture requires real `"unsupported"` results and unchanged entries on a Linux filesystem that rejects the flag for both free and occupied names, such as the observed 9p mount. It also checks actual exclusive hard links and fails rather than skips if either prerequisite is absent; it must not be run as a generic supporting-filesystem test. Run the full archive suite as non-root on both filesystems. Its native-publication row reaches the real after-mkdir SIGKILL barrier on an unsupported filesystem, whereas a supporting filesystem must complete by exclusive rename. A forced-unsupported row additionally exercises real mkdir, death and retry on either filesystem; it does not prove native unsupported capability. The arriving-directory, newer-file, exact-mode, unrecorded-live-mode and recovery checks remain required on both.

## Current root surface by owner

| Category                 | Representative public exports                                                                                                                                                        | Rust owner                                                            | Call style                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ----------------------------------- |
| Search and workspace     | `grep`, `search`, `hasMatch`, `fuzzyFind`, `glob`, `listWorkspace`                                                                                                                   | `grep.rs`, `fd.rs`, `glob.rs`, `workspace.rs`                         | mixed sync/promise                  |
| AST and code structure   | `astGrep`, `astMatch`, `astEdit`, `blockRangeAt`, `nodeChainAt`, `enclosingBlockBoundaries`, `summarizeCode`, `wasmGrammarFor`                                                       | `ast.rs`, `block.rs`, `summary.rs`, `grammars.rs`                     | mixed sync/promise                  |
| Edit engine              | `EditSession`, `EditStore`, edit inspection/diff/grammar helpers, hashline helpers, `notebookToEditableText`                                                                         | `edit.rs`, `crates/edit`                                           | mixed                               |
| OAuth callbacks          | `NativeOAuthCallback`                                                                                                                                                                | `oauth_callback/mod.rs`                                               | class/promises                      |
| Apple Foundation Models  | `appleFmAvailability`, `appleFmGenerate`, `appleFmCancel`                                                                                                                            | `applefm/mod.rs`                                                      | promise, handle/callback, sync      |
| Mermaid rendering        | `renderMermaidAscii`                                                                                                                                                                 | `mermaid/mod.rs`                                                      | sync                                |
| Diff and vectors         | `diffLines`, `diffWords`, `diffLineRuns`, `structuredPatchHunks`, `DiffStream`, `cosineSimilarityPairs`, `mmrRerankIndices`, `vectorIndexTopK`                                       | `diff.rs` (core in `omp-diff`), `vectors.rs`                           | sync transforms; mixed `DiffStream` |
| Shell and PTY            | `executeShell`, `Shell`, `PtySession`                                                                                                                                                | `shell.rs`, `pty.rs`                                                  | classes/promises                    |
| Process and files        | `Process`, `FileLock`, `execReplace`, `renameNoReplace`                                                                                                                              | `ps.rs`, `file_lock/mod.rs`, `fs_publication.rs`                        | classes/mixed                       |
| Desktop and clipboard    | `DesktopSession`, `copyToClipboard`, `readImageFromClipboard`                                                                                                                        | `desktop/mod.rs`, `clipboard.rs`                                      | class, sync, promise                |
| Audio and live media     | `AudioCapture`, `AudioPlayback`, `LiveWebRtcPeer`                                                                                                                                    | `audio.rs`, `live.rs`                                                 | classes/mixed                       |
| Text and highlighting    | `wrapTextWithAnsi`, `truncateToWidth`, `sliceWithWidth`, `extractSegments`, `visibleWidth`, `setHangulCompatJamoWidthOverride`, `highlightCode`, `HighlightStream`, language queries | `text.rs`, `highlight.rs`                                             | sync                                |
| Conversion and rendering | `htmlToMarkdown`, `pdfToMarkdown`, `rasterizeSvg`, `encodeSixel`, `renderSnapcompactPng`, `snapcompactSupportedChars`                                                                | `html.rs`, `pdf.rs`, `svg.rs`, `sixel.rs`, `snapcompact.rs`           | mixed sync/promise                  |
| Tokens and system        | `countTokens`, `truncateToTokens`, macOS appearance, cross-platform power exports, `getWorkProfile`, `deviceCheckGenerateToken`                                                                          | `tokens.rs`, `appearance.rs`, `power.rs`, `prof.rs`, `devicecheck.rs` | mixed                               |
| Spelling (macOS)         | `macOSCheckSpelling`, `macOSAutocorrectWord`, `macOSSpellingGuesses`, `macOSSpellCheckerAvailable`                                                                                   | `spelling.rs`                                                         | mixed sync/promise                  |
| Word prediction          | `TextPredictor` (`ngram`, `smollm`, and macOS-only `apple` engines; served to editors by the omp daemon's `predict` module)                                                             | `predict.rs`, `crates/predict`                                     | class/promises                      |
| Version control          | `vcsDiscover`, `vcsGitClone`, `vcsDetachGitDir`, `vcsJoinPatches`, `vcsValidateHunkSelections`, `VcsRepo`, `VcsGitRepo`, `VcsJjWorkspace`                                            | `vcs.rs`                                                              | mixed sync/promise                  |
| Terminal output          | `isolateThreadStartsFromConsole`                                                                                                                                                     | `console_threads.rs`                                                  | sync                                |
| Console input (Windows)  | `enableConsoleVtInput`, `restoreConsoleInputMode`, `translateWindowsAltGrSequence`                                                                                                   | `console_input.rs`, `altgr.rs`                                        | sync                                |
| Isolation                | `isoBackend`, `isoProbe`, `isoResolve`, `isoIsUnavailableError`, `isoStart`, `isoStop`, `isoDiff`                                                                                    | `iso.rs`                                                              | mixed sync/promise                  |
| Keys                     | `parseKey`, `matchesKey`, Kitty/legacy helpers                                                                                                                                       | `keys.rs`                                                             | sync                                |

Consult `native/index.d.ts` for exact option/result fields and signatures. Notable current signatures include `renderSnapcompactPng(...): Promise<string>`, `readImageFromClipboard(): Promise<ClipboardImage | undefined | null>`, and typed-array vector inputs/results.

`ShellOptions`, `ShellRunOptions`, and `ShellExecuteOptions` accept an injected `ShellFilesystem`. Its error-first `handler` returns a `Promise<ShellFsResponse>` with filesystem failures encoded as `error` data. `nativeLocalPaths: true` bypasses the handler for all host paths and sends only URL paths to it; absent/false routes every path to the handler. Its optional error-first `onFileChange` receives a `ShellFileChange` for each host text file a command's builtins or redirections changed. A run-specific filesystem replaces the session filesystem only for that run.

Newer surface members on existing exports (all present in `native/index.d.ts`):

- `ShellRunResult.workingDir?` — shell working directory after command completion (added 16.3.0), letting hosts sync cwd without a hidden probe command.
- `GrepOptions.maxCountPerFile?` — per-file content-mode match cap (added 15.10.11). Note `GrepOptions` has no `cache` field; directory grep is always uncached (`FuzzyFindOptions`/`GlobOptions` carry the opt-in `cache` flag).
- `snapcompactSupportedChars(font, chars)` — font glyph-capability probe (added 16.2.7).

## Sync, Promise, and callback rules

The call style is part of the public contract:

- CPU-heavy/blocking APIs generally return promises through napi-rs tasks, including `grep`, `glob`, `fuzzyFind`, AST search/edit, `summarizeCodeAsync`, snapcompact rendering, and HTML conversion.
- Tokio-backed operations such as shell, PTY, isolation lifecycle, device check, desktop operations, and live media use promises where declared.
- In-memory transforms and direct probes generally remain synchronous: `search`, `hasMatch`, block boundaries, text/layout helpers, diffs, vector ranking, highlighting, key parsing, and isolation probe/resolve helpers.
- Stateful resources are classes. Their constructors and individual methods can have different sync/async behavior; use the declarations rather than assuming the whole class is asynchronous.

Changing a public function between synchronous and promise-returning is breaking. `renderSnapcompactPng`, for example, must be awaited even though adjacent snapcompact character probing is synchronous.

Callback parameters generated from napi-rs `ThreadsafeFunction` use an error-first shape such as `(error: Error | null, value) => void`. Where a streaming API returns a promise, its callback does not replace that promise. `appleFmGenerate` instead returns a numeric cancellation handle and streams JSON events through its callback. Exact timing and optionality are export-specific.

## Objects, enums, and binary data

`#[napi(object)]` structs become TS interfaces such as search results, AST payloads, shell/PTY results, desktop options/results, audio/live events, and isolation records. napi-rs owns runtime conversion; TypeScript optionality does not provide semantic validation to untyped callers.

The generated runtime enum objects currently are:

- `AstMatchStrictness`
- `DiffSide`
- `Ellipsis`
- `Encoding`
- `FileType`
- `GrepOutputMode`
- `IsoBackendKind`
- `IsoChangeKind`
- `KeyEventType`
- `MacOSAppearance`
- `ProcessStatus`
- `RenameNoReplaceOutcome`
- `ShellFsFileType`
- `ShellFsMissing`
- `ShellFsOp`
- `ShellFsResolve`

Numeric and string enum declarations constrain TypeScript callers but do not by themselves prove that arbitrary untyped values are semantically valid. Binary APIs use typed arrays (`Uint8Array`, `Float32Array`, `Float64Array`, `Uint32Array`) where declared; do not replace them with ordinary arrays without an explicit conversion.

## Import and error behavior

- Importing the root throws if no compatible addon candidate loads. Lazy subpaths defer that failure until a native-backed operation is called.
- Install and compiled candidates normally must report the package version through their stamp or legacy sentinel. A pre-sentinel addon with no release identity can pass a narrow core/desktop compatibility check if its disk file lacks the expected current stamp. Workspace-development candidates skip this validation.
- A resident prior-version addon can produce a restart-specific mismatch; a stale file on disk produces a reinstall diagnosis.
- The loader does not check the full export set. A same-version incomplete build can therefore load and later expose `undefined` members.
- N-API conversion errors throw or reject before Rust business logic runs. Native task and async failures generally reject their promises; `EditSession.apply` returns engine failures as `isError` outcomes instead.

## Binding-change checklist

1. Add or change the owning Rust `#[napi]` item; register a new module in `crates/natives/src/lib.rs`.
2. Run `bun --cwd=packages/natives run build:bindings` when the exported type surface changes. The default Cargo-backed `build` also regenerates declarations/exports; Bazel-backed and explicit-target artifact builds leave them unchanged.
3. Confirm `native/index.d.ts` has the intended JS name, types, optionality, callback shape, and sync/promise return.
4. Confirm the marked block in `native/index.js` contains the class/function and any enum runtime object.
5. Add a lazy subpath wrapper only when deferred loading is required, and then add matching `package.json#exports` runtime/types entries.
6. Update all direct consumers and remove the obsolete implementation when the native path becomes canonical.
7. Run a focused scenario that imports and invokes the changed export against the newly built addon.
