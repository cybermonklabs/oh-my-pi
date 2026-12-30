# Natives Addon Loader Runtime

This page documents `packages/natives/native/loader-state.js`, the runtime between an ESM entrypoint and a validated `pi_natives.*.node` addon.

## Entrypoints and eager/lazy loading

- `native/index.js` calls `loadNative()` at module evaluation and exposes the generated root API.
- `native/desktop.js`, `native/clipboard.js`, `native/path.js`, and `native/vcs.js` defer native loading. Desktop, path, and VCS wrappers cache their selected class/bindings; clipboard calls `loadNative()` on each invocation. Path helpers return their input unchanged without loading on non-Windows platforms.
- Pure loader helpers are exported for focused tests and do not perform detection or filesystem probing until `loadNative()` or `initLoaderContext()` is called.

A successful call is not memoized by JS. Repeated calls rely on `openNativeAddon`'s cache: it opens each `.node` path once with `process.dlopen` and returns the same exports on every later call, as `require`'s module cache did (a second `dlopen` would run the addon's init again and make new classes). Post-load setup is idempotent or best-effort.

## Loader context

`initLoaderContext()` derives:

- `platformTag`: `${platform}-${process.arch}`;
- package version (the expected addon release, subject to the pre-sentinel compatibility exception below);
- package-local `nativeDir` and the directory of `process.execPath`;
- `nativesDir`: the natives directory, `getNativesDir()` from `native/natives-dir.js` ([The natives directory](#the-natives-directory));
- `versionedDir`: `<nativesDir>/<packageVersion>`, with compiled builds isolated below it in `embedded-<sha256>/`; Windows installs stage in `<nativesDir>/<packageVersion>-<first 12 hex digits of the leaf digest>`.
- legacy compiled-binary directory: `%LOCALAPPDATA%/omp` (or `~/AppData/Local/omp`) on Windows, `~/.local/bin` elsewhere;
- workspace/install/compiled mode, optional leaf directory, Windows staging policy, the single `addonFilename` (`pi_natives.<platformTag>.node`), `selectedVariant` (the CPU variant of a compiled binary that embeds a modern addon, null for every other load), and ordered candidates.

Compiled mode is true when a populated embedded manifest exists, `PI_COMPILED` is set, or `import.meta.url` contains a Bun embedded marker (`$bunfs`, `~BUN`, or `%7EBUN`). A non-compiled load is a workspace load when `nativeDir` is outside a `node_modules` path and the core manifest declares no platform leaf in `optionalDependencies`. A release copied into bun's install cache declares its leaf, so it is an installed package even though its path has no `node_modules` segment. Windows path classification is case-insensitive; other platforms use case-sensitive path matching.

## The natives directory

- **Shared resolver:** the loader and pi-utils call `getNativesDir()` from `@oh-my-pi/pi-natives/natives-dir`, so installed grammars and the addon's existing `__ompSetGrammarDir` agree.
- **Precedence:** `PI_NATIVES_DIR`, then `<OMP_DOWNLOAD_ROOT>/natives`, then on Linux/macOS `$XDG_CACHE_HOME/omp/natives` when `$XDG_CACHE_HOME/omp` exists, then `<OMP_CONFIG_ROOT or ~/<PI_CONFIG_DIR or .omp>>/natives`. Absolute overrides are trimmed, `~`-expanded and normalized; empty or relative overrides are ignored. This uses the same profile-independent base-root policy as `DirResolver.baseRootSubdir`, never a profile or agent-directory path.
- **Process lifetime:** the first call freezes the answer. Worker threads inherit it through `node:worker_threads` environment data; it does not become an environment override for commands. pi-utils resolves before applying dotenv, and ignores dotenv `PI_NATIVES_DIR` and `__PI_NATIVES_DIR_HANDOFF`.
- **Bun startup:** Bun can apply its own dotenv before source/npm omp starts. Compiled binaries disable that loading. `resolveWorkerSpawnCmd` passes `--no-env-file` to noncompiled workers and the shared daemon, including workers started after a cwd change; compiled commands and `sameBuild` executable pinning remain unchanged.
- **Launch environment:** ordinary commands retain launch `PI_NATIVES_DIR`, or none, not omp's frozen answer. Linux reads the original exec environment from `/proc/self/environ`; other platforms use a snapshot when `--no-env-file` made it authoritative. When the test preload ran in this process (`PI_TEST_RUNTIME=1` now but not at exec), commands use the scrubbed value, not the developer's procfs value. A child launched by a test with that marker already present uses its own launch environment.
- **Ordinary children:** shell commands and services use `filterChildShellEnv`; language servers, MCP servers, browser processes and build tools use complete client environments without a private handoff (`commandEnvFromParent`). Explicit environment overlays retain precedence. The unified daemon never merges its own environment into these child environments.
- **omp children:** workers (`workerEnvFromParent`) and the shared daemon (`daemonEnvFromParent`) receive the private handoff. The unified daemon reissues only a supplied omp-worker handoff through `managedChildEnv`, with its own pid as the actual spawning parent. Blob, LSP, prediction, disassembly and relay ownership stay in the unified daemon rather than separate feature daemons. Re-exec reissues the consumed handoff for the unchanged pid and parent.
- **Handoff validation:** the child checks every directory-rule input, including HOME/USERPROFILE, and the recorded parent's pid and Linux start time. A different live parent refuses it. A re-parented child accepts it when its recorded parent exited; Linux zombie/dead states and a reused pid with another start time also count as exited. Elsewhere `kill(pid, 0)` cannot distinguish an unreaped zombie, so the child resolves for itself until that parent disappears.
- **No handoff in commands:** the first resolution consumes the environment entry. The native shell and a spawn with no explicit environment can still see the process's original C environment, so `filterChildShellEnv` overrides it with an empty entry in processes started with a handoff. An empty entry is no handoff. A program spawned without an explicit environment can retain the original entry; the parent check rejects it while the recorded parent lives, but cannot distinguish it from an intended orphan after that parent exits.

## Platforms and filenames

Supported publish tags are:

- `linux-x64`
- `linux-arm64`
- `darwin-x64`
- `darwin-arm64`
- `win32-x64`
- `win32-arm64`

An unsupported tag is reported only after probing candidates.

x64 addons are built for the x86-64-v2 floor; hot paths pick AVX2 and newer extensions at runtime through CPU-feature detection inside the addon. The one exception is the linux-x64 release binary: it also embeds `pi_natives.linux-x64-modern.node`, built for x86-64-v3 (AVX2), and chooses between its two addons when it starts ([CPU variant of the linux-x64 binary](#cpu-variant-of-the-linux-x64-binary)).

Workspace loads, package installs, Windows staging and every compiled binary that embeds one addon load one file, `addonFilename = pi_natives.<tag>.node`.

## Candidate ordering

`resolveLoaderCandidates({ addonFilename, ... })` returns one `addonFilename` path per directory, de-duplicated while retaining first occurrence.

### Installed, non-compiled package

1. The leaf package `@oh-my-pi/pi-natives-<tag>`.
2. Package-local `nativeDir`, then the executable directory.

The platform leaf wins over a stale core artifact. Workspace loads deliberately skip leaf resolution. The leaf is found with `require.resolve`; when that misses (a release copied into bun's install cache, where the leaf is a version-pinned sibling `pi-natives-<tag>@<version>@@@N` of the core package), the loader takes the sibling `pi-natives-<tag>` directory in the core package's scope directory that holds `addonFilename`, matching the running version (`pi-natives-<tag>@<version>@@@N`, or the bare `pi-natives-<tag>`).

### Windows `node_modules` staging

When the platform is Windows, the runtime is non-compiled, `nativeDir` contains a `node_modules` segment, and the platform leaf package records its addons (`nativeAddons` in its `package.json`, see [the leaf package's addon list](#the-leaf-packages-addon-list)):

1. The staged copy in `versionedDir`.
2. The leaf package.
3. Package-local `nativeDir`, then the executable directory.

Before probing, `maybeStageNodeModulesAddon()` marks `versionedDir` used and stages the selected platform addon from its leaf package. A regular cached copy of the declared size is reused; otherwise its bytes are checked against the recorded size and SHA-256 and published durably. A complete cached copy remains usable if its directory cannot be touched. Staging failures are recorded and normal candidate probing continues. A leaf without valid addon metadata loads from its installed location, never another install's shared cache.

#### The leaf package's addon list

`scripts/gen-npm-packages.ts` records `nativeAddons.files[]` (`filename`, whole-number `size`, `sha256`) and a `digest` in the leaf manifest. `addonSetDigest()` computes SHA-256 over each `<filename>\0<sha256>\n` in order at package-build time. The first 12 digest digits name the staging directory; startup does not hash an addon merely to name it. Malformed metadata counts as no list.

### Compiled runtime

1. `versionedDir`, then the legacy user-data directory.
2. Package-local `nativeDir`, then the executable directory.

A successfully extracted embedded addon is prepended (for a binary that chose its modern addon, the modern addon's path and then its fallback's); when the binary embeds an addon for this platform and version, the unhashed `versionedDir/<addonFilename>` path is dropped, because older builds of the same version may have written it. Windows staging is disabled in compiled mode.

### CPU variant of the linux-x64 binary

Only a compiled binary whose manifest has `modern` resolves a variant (`selectCpuVariant`):

1. In a worker thread, the variant the thread that started it chose before constructing it. Each thread that resolves a variant puts it in its worker environment data (`setEnvironmentData`), and a worker gets a copy of that data when it is constructed, even when it is given an environment of its own, which can omit both variables below.
2. Else `PI_NATIVE_VARIANT=modern` or `PI_NATIVE_VARIANT=baseline`, which is never cached.
3. Else the private `__PI_NATIVE_VARIANT_CACHE`, which the first context that detected the CPU wrote to `process.env`, so the child processes it starts select the same variant without reading `/proc/cpuinfo` again.
4. Else `modern` when `/proc/cpuinfo` lists `avx2` (`cpuinfoHasAvx2`), `baseline` otherwise.

Other values of any of them are ignored. With `modern`, the loader extracts and tries `pi_natives.linux-x64-modern.node` first; when it fails to extract or to load, the loader extracts the x86-64-v2 `file` and tries it next, so a start that loads the modern addon writes one file. With `baseline`, only `file` is extracted and tried. A start that fails names the variant: `Failed to load pi_natives native addon for linux-x64 (modern)`.

The handoff carries the chosen variant, not the addon that loaded, so threads and processes of one start can still load different addons:

- A worker constructed before its starting thread chose gets no later update, and resolves for itself.
- Each thread falls back on its own: after the modern addon fails to load in one thread, a worker that took `modern` still tries the modern addon first.
- A worker given an environment of its own that omits `__PI_NATIVE_VARIANT_CACHE` writes none when it takes its starting thread's variant, so a child process it starts from that environment resolves for itself.

Neither variable is checked against the CPU. Under `PI_NATIVE_VARIANT=modern`, or a cached `modern`, a CPU without AVX2 loads the modern addon anyway, and the process ends with an illegal instruction (`SIGILL`) once it runs x86-64-v3 code. The fallback cannot catch that: it handles errors that extraction or `dlopen` throws, and the signal is no JavaScript error.

## Embedded manifest and extraction

`embedded-addon.js` is always `embeddedAddon = null` on disk, including the published core. Standalone binary builds replace it in memory with a manifest from `scripts/embed-native.ts` containing:

- `platformTag` and package `version`;
- `file`: a basename-only `filename`, decompressed `size`, build-time `sha256`, and the embedded zstd frame's `zstdPath`;
- in the linux-x64 release only, `modern`: the same fields for `pi_natives.linux-x64-modern.node`, the x86-64-v3 addon. `embeddedAddonFiles({ modern: true })` refuses to build without that file.

Extraction runs only when compiled mode, platform and version match. `extractEmbeddedAddon({ file, targetDir })` writes to `<versionedDir>/embedded-<sha256>/<filename>`, keeping same-size builds of one release, and a build's two addons, apart. Unsafe filenames or SHA-256 values are rejected.

A regular file of the declared size in this build's private directory is reused without re-reading its bytes. Otherwise the loader decompresses the frame, verifies size and SHA-256, writes a unique temporary file, syncs it before rename, and syncs the containing directory where supported (not Windows). A crash cannot publish an unsynced partial copy. Concurrent publication of the same complete build is accepted, and an existing complete copy remains usable on a read-only or foreign-owned cache. A write whose directory was claimed recreates it and writes once more. Unreadable/corrupt frames and size/digest mismatches publish no addon; same-size changes made after publication are not detected.

Extraction errors are accumulated; the loader continues to ordinary candidates.

## Candidate validation and post-load setup

For each candidate:

1. Emit a startup marker when enabled.
2. Open `candidate` with `openNativeAddon`, which calls `process.dlopen` once per successfully opened path. Bun's `require` cannot load a module from a path that contains `?`, which a `HOME`, `PI_NATIVES_DIR` or install directory can hold; `dlopen` takes the path as it is. A failed open caches nothing. Only this build's exact embedded or staged cache candidate can be restored and retried, once, on `ERR_DLOPEN_FAILED` or `MODULE_NOT_FOUND`, even if cleanup already put the file back. Ordinary candidates and unrelated errors are never retried; a persistent failure records the retry's reason before the next candidate is tried.
3. Unless this is workspace development, require `__piNativesBuildVersion()` to return the package version. The build pipeline writes that version into a fixed 64-byte slot (`PI_NATIVES_VERSION_STAMP:<version>` + NUL padding) after linking (`scripts/stamp-native-version.ts`, called from every `scripts/bazel-natives.ts` install, the local cargo build, and the Nix package build), so a release bump edits no Rust input. Addons published before the stamp expose a per-release `__piNativesV<version_with_underscores>` export instead; those are still read as their release for diagnosis.
4. Call `__ompInstallTokioRuntime()` if the addon provides it.
5. Best-effort remove the addon cache directories no omp process has used for a day, other than `versionedDir`.
6. Return the bindings.

The version error distinguishes a previous addon still resident in the current process from a stale file on disk. If the loaded exports report an older release but the candidate bytes contain the current stamp (`PI_NATIVES_VERSION_STAMP:<packageVersion>\0`), the diagnostic says to restart. Otherwise it says to reinstall. The loader does not validate all public exports. As a compatibility exception, an addon with no release identity is accepted if it has `countTokens`, `executeShell`, `visibleWidth`, and a `DesktopSession` with `capture`, `execute`, and `close`, and the candidate bytes do not carry the expected current stamp. An unstamped current addon that exposes the stamp reader is not eligible.

Workspace development skips the version check entirely, so a checkout that pulled a newer release boots before its rebuild. That tolerance is not silent: `native/index.js` uses `missingNativeExport(symbol)` for missing ordinary function exports (release-identity functions remain raw passthroughs), which is `undefined` on a current addon and a throwing stub on a stale one naming the symbol, the addon path, the loaded and expected releases, and `bun run build:native`. `nativeAddonStatus()` reports the same identity (`path`, `version`, `packageVersion`, `stale`, `builtFromOtherSources`) for callers that surface it themselves.

Rust module initialization installs crash diagnostics but does not spawn runtime threads under the dynamic-loader lock. The optional post-load hook installs bounded Windows Tokio and Rayon pools. It is best-effort; older addons or hook failures fall back to napi-rs behavior. Set `PI_DEBUG_STARTUP` to emit synchronous `[startup]` markers to stderr, including hook success/failure.

Cleanup ignores filesystem/probe failures and runs on the main thread. It considers version directories (`<major.minor.patch>` or `<major.minor.patch>-<12 hex digits>`) and sibling `embedded-<sha256>` builds idle for a day, regardless of version, but never this process's active directory or a directory the kernel reports in use. Linux inspects readable `/proc/<pid>/maps`; macOS keeps any holder and treats failed `lsof` probes as in use. Uninspectable processes on Linux cannot protect a directory. Starts touch their version and build directories before extraction or staging, even when reusing a copy. Cleanup claims a stale directory by renaming it to `.<name>.removing.<pid>.<uuid>`, rechecks its time and holders, and restores it if another start used it meanwhile. Interrupted claims receive the same retention policy. If a claim briefly removes this build's candidate between its cache check and dlopen, the loader restores and retries that candidate once; unrelated candidates are never retried. Two builds run in turn keep one copy each, and a build that embeds a modern addon keeps the directories of both its addons, whichever of the two the start loaded. `grammars`, prerelease/non-cache names and ordinary files remain.

## Workspace addons built from other Rust sources

A release difference is not the only way a workspace addon goes stale: an addon of this release built before the checkout's Rust sources changed carries other code under the same version. The native build therefore records the sources it compiled next to the addon, in `<addon>.sources.json`, and a workspace load compares that record with the checkout (`native/workspace-sources.js`). Compiled binaries and package installs never read it.

- **What the sources are:** the source files the build had, listed in the record. They come from the build's roots: for a Cargo build (`CARGO_SOURCE_ROOTS`) `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `.cargo/` and `crates/`; for a Bazel build (`BAZEL_SOURCE_ROOTS`) those, plus the root `BUILD.bazel`, `MODULE.bazel`, `.bazelrc`, `.bazelversion`, `.bazelignore` and `bazel/` (each crate's `BUILD.bazel` is under `crates/`). `MODULE.bazel.lock` is left out: a build rewrites it after `MODULE.bazel` changes, and it follows from `MODULE.bazel`. In a repository whose top level is the tree (`git rev-parse --show-toplevel`), the build lists the files git tracks or would track (`git ls-files --cached --others --exclude-standard`), so gitignored files (tool caches, `__pycache__`) are not sources. Elsewhere (a Docker build context, a tree with no `.git` of its own inside another repository), or when git fails in the repository, it runs the same listing against a throwaway repository, as the Dockerfile's key step does, so the tree's `.gitignore` files still apply, `target` directories are left out and every listed file counts as tracked; only when that fails too, or git cannot run at all, does it list every file, skipping `target` directories and names starting with a dot. A symbolic link is recorded as a link, by its target path, and never followed, so a link loop or a link out of the checkout neither fails the build nor brings in other files.
- **Inputs no listed file names:** a build also takes in files no source file declares. The record covers the two ways it does:
  - a directory a build script scans (`crates/shell/build.rs` compiles every `src/minimizer/defs/*.toml`): the directories each listed `BUILD.bazel` gives its `cargo_build_script` through a `glob()` (its first list or `include = […]`, with its `exclude = […]`), which Bazel requires for a build script to see a file and which Cargo's `rerun-if-changed` matches. The record keeps each glob's patterns and lists the files in that directory they match, gitignored or not, as Bazel gives them to the build script: `*` and `?` within one path segment (a leading dot included), `**` across segments, `exclude` honoured; links are entries, never followed. It keeps the state of the directory and of the directories below it: each one's modification time, change time and inode, so a file added there is seen also when the directory's modification time is put back. A start where one differs lists that directory again, and a matched file added or removed there, gitignored or not, means other sources; a file the globs do not match (a README, a file in a subdirectory a non-recursive glob does not reach, an editor's swap file) changes nothing. A start where all match lists nothing.
  - a `build.rs` Cargo finds by itself in a package's directory: the record notes which package directories (those with a listed `Cargo.toml`) have one, and a start where that differs means other sources.

  Any other file added after the build (an editor backup such as `lib.rs~`, a merge leftover, a new integration test, a snapshot draft) changes nothing, and a new module the addon compiles is seen through the listed file that declares it (`mod`, `include!`). A record listing a path outside the checkout is not judged.
- **Who writes the record:** `scripts/bazel-natives.ts` (Bazel builds, and the copy of a Cargo build it installs elsewhere) and `packages/natives/scripts/build-bindings.ts` (Cargo builds), both through one install order (`installBuiltAddon`, `packages/natives/scripts/install-addon.ts`) and with the build's half of the record, `packages/natives/scripts/rust-sources.ts`, which lists, reads and settles the sources and writes the record; `native/workspace-sources.js` holds what a load needs and what both halves share, so neither the core package nor a compiled binary carries the build's half. The sources are read before the build begins and checked again after it, by content and by each file's size, times and inode, and each scanned directory by its state: when the only listed file that changed is `Cargo.lock`, which Cargo rewrites when a manifest's dependencies changed, the record takes the lock as the build left it; when any other listed file moved during the build, also one put back as it was (an editor's undo, `git stash` and `stash pop`, `touch -r`), or a scanned directory did (a file added there and removed again), the record names no sources (`changed during the build`), because the compiler may have read the edit, so the addon reads as built from other sources until the next build. Opening a file in a scanned directory with an editor that keeps a swap file beside it, during a build, counts too. A `build.rs` added to a package and removed again during the build is not seen. Both builders check the sources again before they install anything, so a check that throws (a listed file that cannot be opened) leaves the old addon, its record and, for a Cargo build, the generated bindings as they were. The record names the addon file by its size and modification time, and the build first sets that time to a whole second, so a copy that keeps only whole seconds (a Docker layer `COPY`, tar) still names the same addon. It also keeps the build's settings (`build`: for Cargo the profile, features and `RUSTFLAGS`; for Bazel the labels, extra arguments and `OMP_BAZEL_RC`) to explain an addon; they are never compared. A `--source` install of prebuilt addons removes any record, since those sources are unknown.
- **What a load compares:** the record holds the digest of the files git tracked at build time (SHA-256 over each one's path and content, a link's target for a link), each untracked listed file's own SHA-256, and a fingerprint (SHA-256 over each listed file's path, size, modification time, change time and inode) of a tree state whose verdict is known. Every file the build and a start read here (each listed source, each listed `BUILD.bazel`, the checkout id, the record) goes through one reader (`native/regular-file.js`): `lstat` must show a regular file, the `open` neither follows a link nor waits (`O_NOFOLLOW | O_NONBLOCK`), `fstat` must show a regular file, and an `open` that fails after the `lstat` is never thrown: a file swapped for a link, a socket or nothing is named by what stands there now, and a regular file still there that cannot be opened (no permission, no descriptor left) is unreadable. So neither a build nor a start blocks on a FIFO, and none throws on a swap: a listed source that is not a regular file (a FIFO, a socket or a device, which a scanned directory may hold) is hashed by its kind alone, and a recorded file replaced by one reads as other sources; a `BUILD.bazel` that is not a regular file has no globs; a checkout id that is not is no id; a record that is not is no record (`unknown`). A listed source that is unreadable has no bytes to judge: a start reads `unknown` and keeps nothing, so it reads `current` again once the file is readable, and a build stops with the `open` error. An untracked file (a new module not yet added, a local cargo config) counts: its bytes must match, and in the checkout that built the addon one that moved or went away means other sources. Only in another checkout of the commit, as robomp's cache and the image seed carry a record between checkouts, is a missing untracked file no difference. The record names the checkout that wrote it by a random id the first build keeps in the checkout's git directory (`<git dir>/omp-checkout-id`: a `.git` directory, also through a link to it, or the directory a `.git` file names, also through a link to that file, resolved against the checkout's real path as git resolves it): the id moves with the checkout (a `mv`, a bind mount at another path, a dev container), and a new checkout, also one made where an old one was, has none until it builds, so it is another checkout. The first build writes the id under a temporary name and links it into place, so builds that start at once in a fresh checkout read one id, and none reads the file empty. A tree with no `.git` of its own (a Docker build context, an export), and a checkout whose git directory cannot be written, are always another checkout. A start reads the record, the addon's size and time, each package's `build.rs`, each scanned directory's state, and every listed file's size, times and inode. It reads the listed files' bytes only for a tree state it has not seen (the fingerprint, and, for a record with an untracked file, whether the judging checkout is the record's), then writes back the state those bytes came from and its verdict (best-effort), so a tree whose files were rewritten with the same content is read once, not at every start. That state is each file's size, times and inode as its own read found them (the descriptor it read, or the `lstat` that named another kind); a file whose read met another kind and then a regular file again has a line no `lstat` gives. The state is kept only when every file still matches it once all are read: a file swapped or edited while a start read it, even one put back as it was, keeps nothing, and the next start reads the bytes again. A build records its state the same way, and one whose files changed while it read them records none, so the first start reads the bytes. The kept state names the rule it was kept under (`seen.version`); a record whose state names another rule reads `unknown` until the next build. A copy of a checkout (robomp's cache, the image seed, a hard-linked tree) has new change times, and one that is not hard-linked new inodes, so its first start reads the bytes once and keeps its own state. A checkout the start cannot write (read-only) reads the bytes at every start whose tree state differs from the one recorded.
- **The verdict:** a digest other than the build's marks the addon `stale` with `builtFromOtherSources`: the stale-addon notice names the addon and its record, and absent exports get the throwing stubs. An addon without a record, or whose record names another addon file (an addon built before records existed, or copied in, as CI's prebuilt addons are), is not judged and loads as before.
- **Times too new to trust (git's racy case):** a kernel stamps files and directories from a clock that moves in ticks, and a change made after a read, in the read's own tick, leaves every time as the read saw it. Measured on 2026-11-19: on a GKE node (Linux 6.12, `/tmp` on overlayfs, `/scratch` on ext4) a directory listed and then given a file kept its state in 1,967 of 2,000 rounds, and a file read and then rewritten with the same size kept its times in 1,991 of 2,000; on Linux 7.0 with XFS, which gives a time seen by a `stat` a fine-grained successor, 0 of 300 for both. So a build and a start keep a file fingerprint, and a scanned directory's state, only when each modification and change time in it is more than two seconds older than the read's start; a newer one is read or listed again at the next start (a record keeps `unsettled` for such a directory). The settle lists again a scanned directory whose state was too new at the build's first read. The two seconds also cover filesystems that keep whole seconds or two (ext3, HFS+, FAT). The cost: a file edited, or a directory changed, within two seconds before a start is read or listed again at the next start.
- **Limit:** a source changed with its size, modification time, change time and inode all as they were, more than two seconds after they were set, is not seen. On Linux, nothing but a change of the system clock sets a file's change time, so an edit whose modification time is put back (`touch -r`, a rename over the file) is seen, as git's own stat check sees it; on Windows a program can set a file's change time (`SetFileInformationByHandle`), so there the claim does not hold. macOS and Windows were not measured (on Windows the change time is NTFS's change time and the inode its file id). Where a filesystem gives no change time or inode (each the same for every state), the fingerprint comes down to size and modification time.
- **Cost:** because the change time and the inode are in the fingerprint, a copy of a checkout (`cp -a`, `rsync -a`, `cp -al`) reads every listed file once at its first start, and a copy whose record cannot be written (read-only) reads them at every start: about 100 ms for this repository's 1,902 listed files. A `chmod` of a source or a hard link to one costs one full read. On a filesystem whose inodes change from one `stat` to the next, the check is no use: a build's settle sees every listed file as moved, so every build records "changed during the build", every start reads `other`, the stale-addon notice shows at every start, and a rebuild does not clear it.

## Failure diagnostics

If no candidate succeeds:

- an unsupported tag throws `Unsupported platform: <tag>`, the supported list, and issue guidance;
- a supported tag throws `Failed to load pi_natives native addon for <platformTag>`, followed by every candidate/preparation error and mode-specific help.

Compiled help lists expected cache paths, suggests deleting the versioned directory, and prints release-download `curl` commands. Installed-package help suggests reinstalling, the local host build (`bun --cwd=packages/natives run build`), and explicit `scripts/bazel-natives.ts <target> --dest packages/natives/native` builds.

## Lifecycle

```text
entrypoint evaluates or lazy wrapper is invoked
  -> initialize loader context
  -> extract the matching embedded addon, if any
  -> otherwise stage Windows node_modules addon, if applicable
  -> open candidates in deterministic order (process.dlopen, once per path)
       -> validate release stamp outside workspace development
       -> install optional post-load runtime; record addon identity
       -> best-effort clean cache directories unused for a day
       -> return bindings
  -> no success: throw unsupported-platform or aggregated load error
```
