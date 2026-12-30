import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
<<<<<<< HEAD
import * as workerThreads from "node:worker_threads";
import * as zlib from "node:zlib";
||||||| 571236a1085b
=======
import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
>>>>>>> 899836acd5f0
import packageJson from "../package.json" with { type: "json" };
import { embeddedAddon } from "./embedded-addon.js";
import { getNativesDir } from "./natives-dir.js";
import { bindingsHaveReleaseIdentity, bindingsReleaseVersion, containsVersionStamp } from "./version-sentinel.js";
import { addonSourcesStampPath, addonSourcesState, uniqueTempPath } from "./workspace-sources.js";

/**
 * Native addon loader for `@oh-my-pi/pi-natives`.
 *
 * Owns every step between "Node imports `native/index.js`" and "the right
 * `pi_natives.<platform>-<arch>*.node` is required, validated, and returned":
 * platform detection, candidate-path resolution, on-disk staging from
 * `node_modules` (Windows update safety), embedded-addon extraction (Bun
 * standalone binaries) with the linux-x64 binary's choice between its
 * x86-64-v3 and x86-64-v2 addons, release-stamp validation, and the aggregated
 * error surface for diagnostic-friendly failures.
 *
 * `native/index.js` is reduced to one `loadNative()` call plus the generated
 * surface-area exports between `MARKER_START`/`MARKER_END` (rewritten by
 * `scripts/gen-enums.ts`); everything else lives here so the pure helpers stay
 * unit-testable without triggering the side-effectful module-load path.
 *
 * Background (issue #823): `bun build --compile --define PI_COMPILED=true`
 * substitutes the bare identifier `PI_COMPILED`, NOT `process.env.PI_COMPILED`,
 * so a runtime read of the env var returns `undefined`. Older CommonJS loader
 * code also saw the original build-host absolute path in `__filename`; ESM
 * `import.meta.url` is rewritten to the bunfs URL. The embedded-addon
 * presence (true iff the build pipeline ran `embed:native`, false in the
 * post-build `--reset` stub) is the authoritative compiled-mode signal.
 */

const SUPPORTED_PLATFORMS = [
	"linux-x64",
	"linux-arm64",
	"darwin-x64",
	"darwin-arm64",
	"win32-x64",
	"win32-arm64",
];

/**
 * Streaming startup marker, enabled by `PI_DEBUG_STARTUP`. Local copy of the
 * pi-utils helper (this loader cannot depend on pi-utils). Synchronous on
 * purpose: extraction/dlopen hangs must still leave the `:start` marker.
 * @param {string} text
 */
function startupMarker(text) {
	if (!process.env.PI_DEBUG_STARTUP) return;
	try {
		fs.writeSync(2, `[startup] ${text}\n`);
	} catch {
		// stderr unavailable; markers are best-effort
	}
}

/**
 * Bun's install cache has no `node_modules` around a release copy, so
 * `require.resolve` cannot reach the platform leaf beside it: a version-pinned
 * sibling (`pi-natives-<tag>@<version>@@@N`) of the core package. Scan the core
 * package's scope directory for the leaf that holds the addon, matching the
 * running version (issue #8901).
 */
function findScopedLeafPackageDir(platformTag, addonFilename) {
	const scopeDir = path.join(import.meta.dir, "..", "..");
	let names;
	try {
		names = fs.readdirSync(scopeDir);
	} catch {
		return null;
	}
	const leafName = `pi-natives-${platformTag}`;
	const leaves = names.filter(name => name === leafName || name.startsWith(`${leafName}@${packageJson.version}@`));
	for (const name of leaves) {
		const dir = path.join(scopeDir, name);
		if (fs.existsSync(path.join(dir, addonFilename))) return dir;
	}
	return null;
}

function resolveLeafPackageDir(platformTag, addonFilename) {
	try {
		const require_ = createRequire(import.meta.url);
		return path.dirname(require_.resolve(`@oh-my-pi/pi-natives-${platformTag}/package.json`));
	} catch {
		return findScopedLeafPackageDir(platformTag, addonFilename);
	}
}

/**
 * The addons a native leaf package records in its package.json (`nativeAddons`,
 * written by `scripts/gen-npm-packages.ts` when the package is built): each one's
 * `filename`, `size` and `sha256`, and the set's `digest`. Null when the package
 * records none, records them in another shape, or its package.json cannot be
 * read: a leaf the loader cannot trust to name its addons is loaded where it is
 * installed.
 *
 * @param {string} packageDir
 * @returns {{ digest: string; files: { filename: string; size: number; sha256: string }[] } | null}
 */
function readPackageAddons(packageDir) {
	try {
		const { nativeAddons } = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
		const hex = /^[0-9a-f]{64}$/;
		// The digest names a directory, so it must be the hex a build writes.
		if (
			hex.test(nativeAddons?.digest) &&
			Array.isArray(nativeAddons.files) &&
			nativeAddons.files.every(
				file =>
					typeof file?.filename === "string" &&
					Number.isSafeInteger(file.size) &&
					file.size >= 0 &&
					hex.test(file.sha256),
			)
		) {
			return nativeAddons;
		}
	} catch {
		// No package.json, or not JSON: nothing to stage.
	}
	return null;
}

// =========================================================================
// Pure helpers — re-exported for unit tests in `packages/natives/test/`.
// =========================================================================

/**
 * @param {{
 *   embeddedAddon: { platformTag: string; version: string; file: unknown } | null | undefined;
 *   env: Record<string, string | undefined>;
 *   importMetaUrl: string | null | undefined;
 * }} input
 * @returns {boolean}
 */
export function detectCompiledBinary({ embeddedAddon, env, importMetaUrl }) {
	if (embeddedAddon) return true;
	if (env && env.PI_COMPILED) return true;
	if (typeof importMetaUrl === "string") {
		if (importMetaUrl.includes("$bunfs")) return true;
		if (importMetaUrl.includes("~BUN")) return true;
		if (importMetaUrl.includes("%7EBUN")) return true;
	}
	return false;
}
/**
 * Decide whether the loader should mirror the package's `native/<filename>.node`
 * into this install's cache directory (`<natives dir>/<version>-<digest prefix>/`,
 * named by the digest the leaf package records) before loading.
 *
 * Windows-only safety net for `bun install -g` updates: when a previous `omp`
 * process is running, bun cannot overwrite the locked `.node` inside
 * `node_modules/@oh-my-pi/pi-natives/native/`, leaving an old binary next to a
 * newer `index.js` and producing `<sym> is not a function` crashes on the next
 * launch. Staging into the digest-named cache:
 *   1. Gives every install's addons their own filesystem path, so concurrent omp
 *      processes never collide on the same file.
 *   2. Makes the running process keep its handle on the cache copy, freeing bun
 *      to overwrite the `node_modules` copy on subsequent updates.
 * Disabled on non-Windows (no file-lock problem), in workspace dev (`nativeDir`
 * is not inside a `node_modules` segment), and for compiled binaries (handled
 * by `maybeExtractEmbeddedAddon`).
 *
 * @param {{ platform: NodeJS.Platform | string; isCompiledBinary: boolean; nativeDir: string }} input
 * @returns {boolean}
 */
export function shouldStageNodeModulesAddon({ platform, isCompiledBinary, nativeDir }) {
	if (platform !== "win32") return false;
	if (isCompiledBinary) return false;
	// Check both separators independently of the host's `path.sep`: this helper
	// is shared by the loader (running on Windows with `\`) and the test suite
	// (typically running on POSIX hosts when CI executes the regression test).
	const normalizedNativeDir = nativeDir.toLowerCase();
	return normalizedNativeDir.includes("\\node_modules\\") || normalizedNativeDir.includes("/node_modules/");
}

/**
 * @param {{
 *   addonFilename: string;
 *   isCompiledBinary: boolean;
 *   stageFromNodeModules?: boolean;
 *   nativeDir: string;
 *   leafPackageDir?: string | null;
 *   execDir: string;
 *   versionedDir: string;
 *   userDataDir: string;
 * }} input
 * @returns {string[]}
 */
export function resolveLoaderCandidates({
	addonFilename,
	isCompiledBinary,
	stageFromNodeModules = false,
	nativeDir,
	leafPackageDir = null,
	execDir,
	versionedDir,
	userDataDir,
}) {
	const dirs = isCompiledBinary
		? [versionedDir, userDataDir, nativeDir, execDir]
		: [
				...(stageFromNodeModules ? [versionedDir] : []),
				...(leafPackageDir ? [leafPackageDir] : []),
				nativeDir,
				execDir,
			];
	return [...new Set(dirs.map(dir => path.join(dir, addonFilename)))];
}

/**
 * Whether `/proc/cpuinfo` text lists the `avx2` flag, which the x86-64-v3 addon needs.
 * @param {string} text
 * @returns {boolean}
 */
export function cpuinfoHasAvx2(text) {
	return /\bavx2\b/i.test(text);
}

<<<<<<< HEAD
function isOlderReleaseVersion(candidate, current) {
	const candidateParts = parseReleaseVersion(candidate);
	// A prerelease (`19.4.11-canary.1`) counts as its release here: every release below
	// 19.4.11 is older, 19.4.11 itself and anything above stays.
	const currentParts = parseReleaseVersion(current.replace(/-[0-9A-Za-z.-]+$/, ""));
	if (!candidateParts || !currentParts) return false;
	for (let index = 0; index < candidateParts.length; index++) {
		if (candidateParts[index] !== currentParts[index]) {
			return candidateParts[index] < currentParts[index];
		}
	}
	return false;
}

// A concurrently starting older OMP binary creates or refreshes this directory
// before extracting its addon. Keep fresh directories long enough for that
// startup to finish; a later launch can reclaim them once they are genuinely
// stale.
const NATIVE_CACHE_CLEANUP_GRACE_MS = 10 * 60_000;

||||||| 571236a1085b
function isOlderReleaseVersion(candidate, current) {
	const candidateParts = parseReleaseVersion(candidate);
	const currentParts = parseReleaseVersion(current);
	if (!candidateParts || !currentParts) return false;
	for (let index = 0; index < candidateParts.length; index++) {
		if (candidateParts[index] !== currentParts[index]) {
			return candidateParts[index] < currentParts[index];
		}
	}
	return false;
}

// A concurrently starting older OMP binary creates or refreshes this directory
// before extracting its addon. Keep fresh directories long enough for that
// startup to finish; a later launch can reclaim them once they are genuinely
// stale.
const NATIVE_CACHE_CLEANUP_GRACE_MS = 10 * 60_000;

=======
>>>>>>> 899836acd5f0
/**
 * Hidden env key for the resolved x64 variant. The first context that detects it writes it
 * here, so the child processes started afterwards inherit the verdict: they select the
 * variant the main thread chose without reading `/proc/cpuinfo` again, which runs to hundreds
 * of KiB on a host with many CPUs.
 */
const VARIANT_CACHE_ENV_KEY = "__PI_NATIVE_VARIANT_CACHE";

/**
 * The x64 CPU variant to load. Resolution order:
 *
 *   1. `inherited`, the variant of the thread that started this worker thread. It wins so that
 *      a worker started with an environment of its own that omits `PI_NATIVE_VARIANT` and the
 *      cached verdict does not select the other variant and map the other addon.
 *   2. `override` (the user-facing `PI_NATIVE_VARIANT`) when it is `modern` or `baseline`.
 *      It wins over the cache and the CPU and is never cached, so a child evaluates its own.
 *   3. A `modern` or `baseline` verdict cached in `env` under `__PI_NATIVE_VARIANT_CACHE`.
 *   4. `detectAvx2()`: `modern` when it reports AVX2, else `baseline`.
 *
 * Other values of any of them are ignored. Non-x64 architectures have no variant. A fresh
 * detection comes back with the cache entry (`cacheEnvKey`/`cacheEnvValue`) for the caller
 * to write to `process.env`; this helper writes nothing.
 *
 * @param {{
 *   arch: string;
 *   inherited?: unknown;
 *   override: string | null | undefined;
 *   env: Record<string, string | undefined>;
 *   detectAvx2: () => boolean;
 * }} input
 * @returns {{
 *   variant: "modern" | "baseline" | null;
 *   source: "non-x64" | "thread" | "override" | "cache" | "detect";
 *   cacheEnvKey?: string;
 *   cacheEnvValue?: string;
 * }}
 */
export function selectCpuVariant({ arch, inherited, override, env, detectAvx2 }) {
	if (arch !== "x64") return { variant: null, source: "non-x64" };
	if (inherited === "modern" || inherited === "baseline") return { variant: inherited, source: "thread" };
	if (override === "modern" || override === "baseline") return { variant: override, source: "override" };
	const cached = env[VARIANT_CACHE_ENV_KEY];
	if (cached === "modern" || cached === "baseline") return { variant: cached, source: "cache" };
	const variant = detectAvx2() ? "modern" : "baseline";
	return { variant, source: "detect", cacheEnvKey: VARIANT_CACHE_ENV_KEY, cacheEnvValue: variant };
}

/**
 * The embedded addons a compiled binary tries, in order. A binary that embeds a modern
 * (x86-64-v3) addon tries it first when `variant` is `modern`, with its x86-64-v2 `file` as
 * the fallback; otherwise it tries `file` alone.
 * @param {{ embeddedAddon: { file: object; modern?: object }; variant: "modern" | "baseline" | null }} input
 * @returns {{ primary: object; fallback: object | null }}
 */
export function selectEmbeddedAddonFiles({ embeddedAddon, variant }) {
	if (variant === "modern" && embeddedAddon.modern) {
		return { primary: embeddedAddon.modern, fallback: embeddedAddon.file };
	}
	return { primary: embeddedAddon.file, fallback: null };
}

// =========================================================================

/**
 * Hex digits of a Windows leaf package's addon-set digest that name its staging
 * directory, `<version>-<digest prefix>`: 48 bits, so two installs do not collide
 * by chance.
 */
const BUILD_DIGEST_PREFIX_LENGTH = 12;

/**
 * The names of addon cache directories: `<major.minor.patch>-<digest prefix>`, a
 * Windows install's own, and `<major.minor.patch>`, which holds compiled builds'
 * `embedded-<sha256>` directories and older loaders' flat copies. Every other
 * entry (`grammars`, prerelease names, files) is never cleaned up.
 */
const NATIVE_CACHE_DIR_NAME = new RegExp(`^\\d+\\.\\d+\\.\\d+(?:-[0-9a-f]{${BUILD_DIGEST_PREFIX_LENGTH}})?$`);

/**
 * A cache directory cleanup has claimed for removal (`.<name>.removing.<pid>.<uuid>`).
 * The leading dot keeps it out of {@link NATIVE_CACHE_DIR_NAME}, so no start reaches it.
 */
const CLAIMED_CACHE_DIR_NAME = /^\..+\.removing\.\d+\.[0-9a-f-]{36}$/;

// Every start marks the directory it loads from as used (`prepareNativeVersionDir`),
// and cleanup keeps each directory used within this window, whatever its version:
// two builds run in turn, of one release or of two, keep both their extracted
// addons instead of extracting one at each switch, and a directory a concurrent
// start is populating is never swept from under it. A build nobody has started
// for a day loses its directory and extracts again if it ever starts.
const NATIVE_CACHE_RETENTION_MS = 24 * 60 * 60_000;

/**
 * The file calls the addon cache makes: preparing, cleaning up, checking, reading, writing and
 * restoring cache files. `node:fs`, unless a test replaces them.
 * @type {typeof fs}
 */
let io = fs;

/**
 * Replace the addon cache's file calls (`undefined` restores them), so a test can rename a
 * cache directory away between a check and the load, as a cleanup in another process can, or
 * record the calls. The replacement reaches this module instance only.
 * @param {Partial<typeof fs> | undefined} replacement
 */
export function __setAddonFileIoForTests(replacement) {
	io = replacement ? { ...fs, ...replacement } : fs;
}

/**
 * Create an addon cache directory and mark it used now, before extraction or
 * staging begins. Recursive mkdir does not update the mtime of an existing
 * directory, so the explicit touch is what keeps a directory in use, or
 * partially populated, out of concurrent cleanup.
 *
 * @param {string} versionedDir
 */
export function prepareNativeVersionDir(versionedDir) {
	io.mkdirSync(versionedDir, { recursive: true });
	const now = new Date();
	io.utimesSync(versionedDir, now, now);
}

/**
 * Processes holding a file under `dir` mapped (Linux) or open (macOS), and
 * whether the probe could inspect every process. Windows refuses to unlink a
 * loaded DLL, so nothing there needs a probe.
 *
 * @param {string} dir
 * @returns {{ holders: number[]; complete: boolean }}
 */
export function nativeCacheHolders(dir) {
	const holders = [];
	if (process.platform === "darwin") {
		// lsof walks every process's descriptors: about 1 s per 1,000 processes.
		// `-b` would skip the stat calls `+D` needs to match the tree.
		const result = childProcess.spawnSync("/usr/sbin/lsof", ["-nP", "-Fp", "+D", dir], { timeout: 5_000 });
		for (const line of (result.stdout?.toString() ?? "").split("\n")) {
			if (line.startsWith("p")) holders.push(Number(line.slice(1)));
		}
		// lsof exits 1 with no output when no process holds a file in the tree.
		// Failed, killed, or warning probes are incomplete.
		const complete =
			!result.error &&
			(result.stderr?.length ?? 0) === 0 &&
			(result.status === 0 || (result.status === 1 && holders.length === 0));
		return { holders, complete };
	}
	if (process.platform === "linux") {
		// dlopen closes its descriptor, but the file remains in the process's
		// memory map until it exits. /proc escapes newline in mapped paths.
		const prefix = `${fs.realpathSync(dir)}/`.replaceAll("\n", "\\012");
		for (const pid of fs.readdirSync("/proc")) {
			if (!/^\d+$/.test(pid)) continue;
			const procDir = `/proc/${pid}`;
			try {
				if (fs.readFileSync(`${procDir}/maps`, "utf8").includes(prefix)) holders.push(Number(pid));
			} catch (err) {
				// Exited, or unreadable: another user's process, PID 1 and system
				// daemons, and same-uid processes holding capabilities we lack
				// (`systemd --user`) all refuse an unprivileged reader. Counting
				// those as holders would disable cleanup on every host, so a cache
				// is reclaimed under sessions this process cannot inspect.
				if (err.code === "ENOENT" || err.code === "ESRCH" || err.code === "EACCES" || err.code === "EPERM")
					continue;
				throw err;
			}
		}
	}
	return { holders, complete: true };
}

// Check the kernel rather than a loader-written lease: already running releases
// do not know about the new cleanup policy. An incomplete probe must not
// authorize deletion.
function nativeCacheInUse(dir) {
	const { holders, complete } = nativeCacheHolders(dir);
	return holders.length > 0 || !complete;
}

/**
 * Claim an idle cache before deleting it, then recheck its activity and kernel
 * holders. A concurrent start can touch or load it between the first probe and
 * the rename; in that case restore it, or leave the private name for cleanup
 * when a newer directory already occupies the original path.
 */
function removeIdleNativeCache(dir, inUse) {
	const before = io.statSync(dir);
	if (!before.isDirectory() || Date.now() - before.mtimeMs < NATIVE_CACHE_RETENTION_MS) return false;
	if (inUse(dir)) {
		const now = new Date();
		io.utimesSync(dir, now, now);
		return false;
	}
	const after = io.statSync(dir);
	if (after.ino !== before.ino || after.dev !== before.dev || after.mtimeMs !== before.mtimeMs) return false;
	const claimed = path.join(path.dirname(dir), `.${path.basename(dir)}.removing.${process.pid}.${crypto.randomUUID()}`);
	io.renameSync(dir, claimed);
	if (Date.now() - io.statSync(claimed).mtimeMs < NATIVE_CACHE_RETENTION_MS || inUse(claimed)) {
		try {
			io.renameSync(claimed, dir);
		} catch {
			// A start recreated the original path. Never remove a copy still in use.
		}
		return false;
	}
	io.rmSync(claimed, { recursive: true, force: true });
	return true;
}

/**
 * Remove cache directories unused for a day, except this process's directory
 * and any directory the kernel reports in use. Claimed directories left by an
 * interrupted cleanup receive the same retention and holder checks.
 * @param {{ nativesDir: string; currentDir: string; inUse?: (dir: string) => boolean }} input
 * @returns {string[]}
 */
export function cleanupStaleNativeVersions({ nativesDir, currentDir, inUse = nativeCacheInUse }) {
	const removed = [];
	let entries;
	try {
		entries = io.readdirSync(nativesDir, { withFileTypes: true });
	} catch {
		return removed;
	}

	const stale = targetPath => Date.now() - io.statSync(targetPath).mtimeMs >= NATIVE_CACHE_RETENTION_MS;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const targetPath = path.join(nativesDir, entry.name);
		try {
			if (CLAIMED_CACHE_DIR_NAME.test(entry.name)) {
				if (stale(targetPath) && !inUse(targetPath)) io.rmSync(targetPath, { recursive: true, force: true });
				continue;
			}
			if (!NATIVE_CACHE_DIR_NAME.test(entry.name) || targetPath === currentDir) continue;
			if (removeIdleNativeCache(targetPath, inUse)) removed.push(targetPath);
		} catch {
			// Stale caches are opportunistic cleanup only.
		}
	}
	return removed;
}

// Side-effectful loader. Everything below runs only when `loadNative()` is
// called from `native/index.js` — tests that only import the pure helpers
// above pay nothing for CPU detection or fs probes.
// =========================================================================

/** Whether this Linux x64 CPU has AVX2, by `/proc/cpuinfo`; only the linux-x64 binary embeds a modern addon. */
function detectAvx2Support() {
	if (process.platform !== "linux" || process.arch !== "x64") return false;
	try {
		return cpuinfoHasAvx2(fs.readFileSync("/proc/cpuinfo", "utf8"));
	} catch {
		return false;
	}
}

/**
 * Key of this thread's variant in its worker-thread environment data (`setEnvironmentData`).
 * A worker gets a copy of that data when it is constructed, even with an environment of its
 * own, so a worker started after this thread chose selects the same variant. It hands over
 * the choice, not the addon that loaded: each thread falls back on its own, and a worker
 * constructed earlier gets no update. Children get only the env cache, from a fresh detection.
 */
const VARIANT_THREAD_DATA_KEY = "@oh-my-pi/pi-natives/cpu-variant";

function resolveCpuVariant() {
	const result = selectCpuVariant({
		arch: process.arch,
		inherited: getEnvironmentData(VARIANT_THREAD_DATA_KEY),
		override: process.env.PI_NATIVE_VARIANT,
		env: process.env,
		detectAvx2: detectAvx2Support,
	});
	if (result.cacheEnvKey) process.env[result.cacheEnvKey] = result.cacheEnvValue;
	setEnvironmentData(VARIANT_THREAD_DATA_KEY, result.variant);
	return result.variant;
}

function isSafeEmbeddedAddonFilename(filename) {
	return filename.length > 0 && path.basename(filename) === filename && !filename.includes("/") && !filename.includes("\\");
}

/**
 * Each build has its own SHA-256-named path, never a shared version-only file.
 * Atomic publication of verified bytes makes a regular file of the declared
 * size reusable without hashing the addon at every start.
 */
const EMBEDDED_ADDON_DIR_PREFIX = "embedded-";

export function embeddedAddonPath(targetDir, file) {
	return path.join(targetDir, `${EMBEDDED_ADDON_DIR_PREFIX}${file.sha256}`, file.filename);
}

function isCachedAddonCurrent(targetPath, file) {
	try {
		const stat = io.statSync(targetPath);
		return stat.isFile() && stat.size === file.size;
	} catch (err) {
		if (err && err.code === "ENOENT") return false;
		throw err;
	}
}

/**
<<<<<<< HEAD
 * macOS attaches `com.apple.quarantine` to every file a quarantine-enabled
 * process writes, including `omp` when Chrome spawns it as the extension's
 * native messaging host, and Gatekeeper then judges the addon at `dlopen()`
 * (issue #22863). The bytes come from this signed executable, not a download,
 * so the attribute is dropped before the file is published. Best-effort: the
 * addon's own Developer ID signature still covers a failure.
 */
function clearQuarantine(filePath) {
	if (process.platform !== "darwin") return;
	try {
		childProcess.spawnSync("/usr/bin/xattr", ["-d", "com.apple.quarantine", filePath], {
			stdio: "ignore",
			timeout: 5_000,
		});
	} catch {
		// Best-effort: the addon's own Developer ID signature covers a failure.
	}
}

/**
 * Decompress an embedded addon's zstd frame with whichever runtime exposes zstd:
 * Bun's native helper, or Node's `node:zlib` implementation where available.
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
function zstdDecompressSync(data) {
	const bunDecompress = globalThis.Bun?.zstdDecompressSync;
	if (typeof bunDecompress === "function") return bunDecompress(data);
	if (typeof zlib.zstdDecompressSync === "function") return zlib.zstdDecompressSync(data);
	throw new Error(
		"Embedded pi_natives addon extraction requires zstd decompression support " +
			"(Bun's zstdDecompressSync or Node.js >= 22.15 node:zlib.zstdDecompressSync).",
	);
}

function writeEmbeddedAddonFile(targetPath, content) {
	const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
||||||| 571236a1085b
function writeEmbeddedAddonFile(targetPath, content) {
	const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
=======
 * Throw unless `content` has the size and SHA-256 its manifest records for `file`;
 * `kind` names the manifest (`Embedded`, `Staged`) in the error.
 */
function checkAddonBytes(kind, file, content) {
	if (content.length !== file.size) {
		throw new Error(`${kind} addon size mismatch for ${file.filename}: expected ${file.size}, got ${content.length}`);
	}
	const digest = new Bun.CryptoHasher("sha256").update(content).digest("hex");
	if (digest !== file.sha256) {
		throw new Error(`${kind} addon digest mismatch for ${file.filename}: expected sha256 ${file.sha256}, got ${digest}`);
	}
}

/**
 * Write `content` to `targetPath` so that a file there is whole, even after a
 * crash: a temporary file synced to disk, renamed over the target, then the
 * directory synced so the rename survives too (not on Windows, which cannot open
 * a directory).
 */
function writeCachedAddon(targetPath, content) {
>>>>>>> 899836acd5f0
	try {
<<<<<<< HEAD
		fs.writeFileSync(tempPath, content, { mode: 0o755 });
		clearQuarantine(tempPath);
		fs.renameSync(tempPath, targetPath);
||||||| 571236a1085b
		fs.writeFileSync(tempPath, content, { mode: 0o755 });
		fs.renameSync(tempPath, targetPath);
=======
		writeCachedAddonOnce(targetPath, content);
	} catch (err) {
		// Cleanup can claim a directory a start marked used a moment before
		// (`cleanupStaleNativeVersions` renames it away, then back): write once
		// more into the directory there now.
		if (err?.code !== "ENOENT") throw err;
		prepareNativeVersionDir(path.dirname(targetPath));
		writeCachedAddonOnce(targetPath, content);
	}
}

/** @see writeCachedAddon */
function writeCachedAddonOnce(targetPath, content) {
	// Unique per write: worker threads share this process's pid, and may share its clock's millisecond.
	const tempPath = uniqueTempPath(targetPath);
	try {
		const fd = io.openSync(tempPath, "w", 0o755);
		try {
			io.writeFileSync(fd, content);
			io.fsyncSync(fd);
		} finally {
			io.closeSync(fd);
		}
		io.renameSync(tempPath, targetPath);
>>>>>>> 899836acd5f0
	} catch (err) {
		try {
			io.unlinkSync(tempPath);
		} catch {
			// Best-effort cleanup only.
		}
		throw err;
	}
	if (process.platform === "win32") return;
	try {
		const dirFd = io.openSync(path.dirname(targetPath), "r");
		try {
			io.fsyncSync(dirFd);
		} finally {
			io.closeSync(dirFd);
		}
	} catch {
		// The file is whole and in place; a directory that cannot be synced only
		// leaves the rename to the file system's own schedule.
	}
}

/**
 * Mark the version and build directories used, verify the decompressed size
 * and SHA-256, and publish the single addon durably. An existing complete copy
 * remains usable when its cache cannot be touched (read-only or foreign-owned).
 */
export function extractEmbeddedAddon({ file, targetDir }) {
	if (!isSafeEmbeddedAddonFilename(file.filename)) {
		throw new Error(`Unsafe embedded addon filename: ${file.filename}`);
	}
	if (!/^[0-9a-f]{64}$/.test(file.sha256)) {
		throw new Error(`Unsafe embedded addon sha256 for ${file.filename}: ${file.sha256}`);
	}
	const targetPath = embeddedAddonPath(targetDir, file);
	let prepareError = null;
	try {
		prepareNativeVersionDir(targetDir);
		prepareNativeVersionDir(path.dirname(targetPath));
	} catch (err) {
		prepareError = err;
	}
	if (isCachedAddonCurrent(targetPath, file)) return null;
	if (prepareError) throw prepareError;
<<<<<<< HEAD
	const content = zstdDecompressSync(fs.readFileSync(file.zstdPath));
	if (content.length !== file.size) {
		throw new Error(`Embedded addon size mismatch for ${file.filename}: expected ${file.size}, got ${content.length}`);
	}
||||||| 571236a1085b
	const content = Bun.zstdDecompressSync(fs.readFileSync(file.zstdPath));
	if (content.length !== file.size) {
		throw new Error(`Embedded addon size mismatch for ${file.filename}: expected ${file.size}, got ${content.length}`);
	}
=======
	const content = Bun.zstdDecompressSync(io.readFileSync(file.zstdPath));
	checkAddonBytes("Embedded", file, content);
>>>>>>> 899836acd5f0
	try {
		writeCachedAddon(targetPath, content);
	} catch (err) {
		// Windows can refuse the rename after another process loaded the same build.
		if (isCachedAddonCurrent(targetPath, file)) return null;
		throw err;
	}
	return targetPath;
}

/**
 * Best-effort removal of `embedded-<sha256>` directories idle for a day, except
 * this build's own: one per addon it embeds (`keepHashes`), whichever addon the
 * start loaded. Fresh and in-use copies remain available.
 */
export function pruneStaleEmbeddedAddons({ targetDir, keepHashes, inUse = nativeCacheInUse }) {
	const keep = new Set(keepHashes.map(hash => `${EMBEDDED_ADDON_DIR_PREFIX}${hash}`));
	const removed = [];
	let entries;
	try {
		entries = io.readdirSync(targetDir, { withFileTypes: true });
	} catch {
		return removed;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || keep.has(entry.name)) continue;
		const dir = path.join(targetDir, entry.name);
		try {
			if (CLAIMED_CACHE_DIR_NAME.test(entry.name)) {
				if (Date.now() - io.statSync(dir).mtimeMs >= NATIVE_CACHE_RETENTION_MS && !inUse(dir)) {
					io.rmSync(dir, { recursive: true, force: true });
				}
				continue;
			}
			if (!/^embedded-[0-9a-f]+$/.test(entry.name)) continue;
			if (removeIdleNativeCache(dir, inUse)) removed.push(dir);
		} catch {
			// Cache cleanup must not prevent startup.
		}
	}
	return removed;
}

/**
 * This build's embedded addons when it targets this platform and version, in the order
 * {@link selectEmbeddedAddonFiles} gives for the context's CPU variant; else null.
 */
function matchingEmbeddedAddonFiles(ctx) {
	if (
		!ctx.isCompiledBinary ||
		!embeddedAddon ||
		embeddedAddon.platformTag !== ctx.platformTag ||
		embeddedAddon.version !== ctx.packageVersion
	) {
		return null;
	}
	return selectEmbeddedAddonFiles({ embeddedAddon, variant: ctx.selectedVariant });
}

function maybeExtractEmbeddedAddon(ctx, file, errors) {
	if (!file) return null;

	startupMarker("native:extractEmbeddedAddon:start");
	try {
		extractEmbeddedAddon({ file, targetDir: ctx.versionedDir });
		return embeddedAddonPath(ctx.versionedDir, file);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		errors.push(`embedded addon extraction (${file.filename}): ${message}`);
		return null;
	}
}

/**
 * Never probe a shared version-only cache when this binary embeds its own
 * addon: a same-version build may have populated that legacy path.
 * @param {{ candidates: string[]; versionedDir: string; hasEmbedded: boolean; embedded: string[]; staged: string | null }} input
 */
export function resolveRuntimeCandidates({ candidates, versionedDir, hasEmbedded, embedded, staged }) {
	const shared = hasEmbedded ? candidates.filter(candidate => path.dirname(candidate) !== versionedDir) : candidates;
	return [...new Set([...embedded, ...(staged ? [staged] : []), ...shared])];
}

/**
 * Stage the leaf's one platform addon on Windows into the directory its
 * build-time digest names. Verify new bytes before durable publication, and
 * reuse a complete copy without reading the package addon again.
 */
export function maybeStageNodeModulesAddon(ctx, errors) {
	if (!ctx.stageFromNodeModules) return null;
	const file = ctx.stagedAddons.files.find(entry => entry.filename === ctx.addonFilename);
	if (!file || !isSafeEmbeddedAddonFilename(file.filename)) return null;
	const targetPath = path.join(ctx.versionedDir, file.filename);
	try {
		try {
			prepareNativeVersionDir(ctx.versionedDir);
		} catch (err) {
			if (isCachedAddonCurrent(targetPath, file)) return targetPath;
			throw err;
		}
		if (!isCachedAddonCurrent(targetPath, file)) {
			const content = io.readFileSync(path.join(ctx.leafPackageDir, file.filename));
			checkAddonBytes("Staged", file, content);
			try {
				writeCachedAddon(targetPath, content);
			} catch (err) {
				if (!isCachedAddonCurrent(targetPath, file)) throw err;
			}
		}
		return targetPath;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		errors.push(`staged addon copy (${file.filename}): ${message}`);
		return null;
	}
}

/**
 * Before release identities existed, published native addons still shared
 * this stable core ABI. Let those on-disk addons bridge a package-version bump
 * when they expose the signature; keep every identified addon and a current
 * on-disk file paired with resident old exports on the strict path below.
 */
function isCompatiblePreSentinelNativeAddon(bindings, diskHasExpectedStamp) {
	if (diskHasExpectedStamp) return false;
	if (bindingsHaveReleaseIdentity(bindings)) return false;
	return (
		typeof bindings.countTokens === "function" &&
		typeof bindings.executeShell === "function" &&
		typeof bindings.visibleWidth === "function" &&
		typeof bindings.DesktopSession === "function" &&
		typeof bindings.DesktopSession.prototype?.capture === "function" &&
		typeof bindings.DesktopSession.prototype?.execute === "function" &&
		typeof bindings.DesktopSession.prototype?.close === "function"
	);
}

export function validateLoadedBindings(ctx, bindings, candidate) {
	// In workspace dev (running out of `packages/natives/native/` rather than a
	// `node_modules` install or a compiled bundle) the local `.node` only gains
	// the new release stamp after `bun --cwd=packages/natives run build`. Skip
	// validation there so a stale post-pull dev tree boots while the rebuild
	// completes; install and compiled-binary paths still validate. The mismatch
	// is not swallowed silently: `native/index.js` exports `missingNativeExport`
	// for every symbol the stale addon predates, so the first call through one
	// reports the addon, both releases, and the rebuild command.
	if (ctx.isWorkspaceLoad) return;
	const residentVersion = bindingsReleaseVersion(bindings);
	if (residentVersion === ctx.packageVersion) return;

	// The bindings report another release (or none). Distinguish two failure
	// modes by what the file on disk carries:
	//   - disk stale: the `.node` on disk predates this loader (its own build);
	//     reinstalling re-syncs the file.
	//   - process stale: an in-place upgrade landed a new release on disk while
	//     this process still holds the previous addon generation resident in the
	//     dynamic-loader's native-module cache. `require` returns those old
	//     exports, which report the PRIOR release — disk is already consistent,
	//     so reinstall is a no-op and only restarting the process re-syncs.
	// Resident exports alone cannot tell these apart: `require` returns the
	// same exports in both cases. The restart diagnosis is valid only when the
	// selected file itself carries the current stamp; otherwise a restart would
	// simply reload stale disk.
	let diskHasExpectedStamp = false;
	try {
		diskHasExpectedStamp = containsVersionStamp(fs.readFileSync(candidate), ctx.packageVersion);
	} catch {
		// The successful require above normally guarantees readability. If the
		// file disappears concurrently, retain the safe reinstall diagnosis.
	}
	if (isCompatiblePreSentinelNativeAddon(bindings, diskHasExpectedStamp)) return;
	if (residentVersion && diskHasExpectedStamp) {
		throw new Error(
			`Loaded ${candidate}, which reports @oh-my-pi/pi-natives@${residentVersion}, but this loader is ` +
				`@${ctx.packageVersion}. omp was upgraded to ${ctx.packageVersion} while this session was running; ` +
				`the ${residentVersion} addon is still resident in this process. Disk is already consistent — ` +
				`restart omp to pick up ${ctx.packageVersion} (reinstalling changes nothing).`,
		);
	}
	throw new Error(
		`Loaded ${candidate} but it reports ${residentVersion ? `@oh-my-pi/pi-natives@${residentVersion}` : "no release version"}, ` +
			`not the @${ctx.packageVersion} this loader expects. The .node file on disk is from a different ` +
			"release than this loader — reinstall to re-sync.",
	);
}

/**
 * Identity of the addon `loadNative()` returned, in the shape the
 * missing-export diagnostic reports. Null until a load succeeds.
 * @type {{ path: string; version: string | null; packageVersion: string; stale: boolean; builtFromOtherSources: boolean } | null}
 */
let loadedAddon = null;

/**
 * Describe a loaded addon so a symbol it predates can name the file, the
 * release the file came from, and the release this tree expects.
 *
 * A workspace load also asks whether the addon of this release was built from
 * the checkout's own Rust sources (`workspace-sources.js`): the checkout skips
 * release validation, so an addon built before its Rust sources changed would
 * otherwise load as current. Only an addon whose build record names other
 * sources is stale; one without a record (built before records existed, or
 * copied in, as CI's prebuilt addons are) is not judged. Compiled binaries and
 * package installs never ask.
 * @param {Record<string, unknown>} bindings
 * @param {string} candidate
 * @param {{ packageVersion: string; isWorkspaceLoad: boolean; nativeDir: string }} ctx
 */
export function describeLoadedAddon(bindings, candidate, ctx) {
	const version = bindingsReleaseVersion(bindings);
	const otherRelease = version !== ctx.packageVersion;
	// `nativeDir` is `<checkout>/packages/natives/native` on a workspace load.
	const builtFromOtherSources =
		!otherRelease &&
		ctx.isWorkspaceLoad &&
		addonSourcesState(candidate, path.resolve(ctx.nativeDir, "..", "..", "..")) === "other";
	return {
		path: candidate,
		version,
		packageVersion: ctx.packageVersion,
		stale: otherRelease || builtFromOtherSources,
		builtFromOtherSources,
	};
}

/**
 * The addon behind this process's `@oh-my-pi/pi-natives` exports.
 * @returns {{ path: string; version: string | null; packageVersion: string; stale: boolean; builtFromOtherSources: boolean } | null}
 */
export function nativeAddonStatus() {
	return loadedAddon;
}

/**
 * Stand-in for an export the loaded addon does not provide.
 *
 * A workspace tree tolerates a release mismatch on purpose: a checkout that
 * pulled a new release keeps running until `bun run build:native` finishes
 * (see `validateLoadedBindings`), and PR CI loads release addons under a newer
 * checkout the same way. Such an addon has no value for any symbol added after
 * its build, so a bare `undefined` export surfaced as `<symbol> is not a
 * function` — every `write` call in a tree that pulled the read-projection
 * guard, for one — with nothing naming the stale addon.
 *
 * Only a stale addon gets the stub. On a current addon an absent export is not
 * version drift but a symbol this build does not implement, and callers probe
 * for exactly that (`typeof native.x === "function"`); they must keep seeing
 * `undefined`.
 * @param {string} symbolName
 * @param {ReturnType<typeof nativeAddonStatus>} [addon]
 * @returns {((...args: unknown[]) => never) | undefined}
 */
export function missingNativeExport(symbolName, addon = loadedAddon) {
	if (!addon?.stale) return undefined;
	return () => {
		throw new Error(missingNativeExportMessage(symbolName, addon));
	};
}

/**
 * Static reads a {@link missingNativeClass} stand-in answers normally rather
 * than throwing: the function-object intrinsics every caller and inspector
 * touches, and `then`, so an accidental `await` on the export resolves to the
 * class instead of exploding somewhere unrelated.
 */
const CLASS_STUB_PLAIN_STATICS = new Set(["prototype", "name", "length", "constructor", "then"]);

/**
 * Class counterpart of {@link missingNativeExport}: a stand-in that fails with
 * the addon's identity attached instead of as a bare `undefined` export, which
 * surfaces as `undefined is not a constructor` at the callsite and names
 * nothing.
 *
 * Same staleness rule as the function stub: only a stale addon gets a
 * stand-in, so `typeof native.Thing === "function"` capability probes against
 * a current addon keep their meaning.
 *
 * Several of these classes are entered through a static rather than a
 * constructor — `FileLock.tryAcquire`, `IpcServer.listen`, `Process.fromPid`,
 * `PowerAssertion.start` — so the stand-in answers any other static read with
 * the same diagnostic. Only a stale addon reaches it, and only for a class
 * that addon does not carry, so nothing on a healthy tree meets a proxy.
 * @param {string} symbolName
 * @param {ReturnType<typeof nativeAddonStatus>} [addon]
 * @returns {(new (...args: unknown[]) => never) | undefined}
 */
export function missingNativeClass(symbolName, addon = loadedAddon) {
	if (!addon?.stale) return undefined;
	const stub = class MissingNativeClass {
		constructor() {
			throw new Error(missingNativeExportMessage(symbolName, addon));
		}
	};
	return new Proxy(stub, {
		get(target, key, receiver) {
			if (typeof key === "symbol" || CLASS_STUB_PLAIN_STATICS.has(key)) return Reflect.get(target, key, receiver);
			throw new Error(missingNativeExportMessage(`${symbolName}.${key}`, addon));
		},
	});
}

/**
 * Actionable text for {@link missingNativeExport}. `addon` is injectable so the
 * wording can be pinned without a stale `.node` on disk.
 * @param {string} symbolName
 * @param {ReturnType<typeof nativeAddonStatus>} [addon]
 * @returns {string}
 */
export function missingNativeExportMessage(symbolName, addon = loadedAddon) {
	const rebuild = "rebuild it with `bun run build:native`";
	if (!addon) return `@oh-my-pi/pi-natives does not export \`${symbolName}\`; ${rebuild}.`;
	if (!addon.stale) {
		return `@oh-my-pi/pi-natives export \`${symbolName}\` is missing from ${addon.path}; ${rebuild}.`;
	}
	if (addon.builtFromOtherSources) {
		return (
			`@oh-my-pi/pi-natives export \`${symbolName}\` is missing: ${addon.path} was built from Rust sources ` +
			`other than this checkout's — ${rebuild}.`
		);
	}
	const loaded = addon.version
		? `the @oh-my-pi/pi-natives@${addon.version} addon`
		: "an addon without a release stamp";
	return (
		`@oh-my-pi/pi-natives export \`${symbolName}\` is missing: ${addon.path} is ${loaded}, not ` +
		`@${addon.packageVersion} — ${rebuild}.`
	);
}

/**
 * One-line notice for a workspace addon built from another release or source tree. `stale` is any release or source
 * difference, so the wording must not assume the addon is the older side.
 * @param {{ path: string; version: string | null; packageVersion: string; stale: boolean; builtFromOtherSources: boolean }} addon
 * @returns {string}
 */
export function staleWorkspaceAddonNotice(addon) {
	const loaded = addon.builtFromOtherSources
		? `${addon.path} was built from Rust sources other than this checkout's (its build recorded them in ` +
			`${addonSourcesStampPath(addon.path)}).`
		: `${addon.path} is ${addon.version ? `@oh-my-pi/pi-natives@${addon.version}` : "an addon without a release stamp"}, ` +
			`but this checkout is @${addon.packageVersion}.`;
	return (
		`[pi-natives] ${loaded} ` +
		"Symbols this checkout expects may be missing and shared ones may behave differently; " +
		"run `bun run build:native` before trusting results from this tree.\n"
	);
}

const staleNoticeState = { reported: false };

/**
 * Report a stale workspace addon once on the main thread, never in the TUI's
 * worker threads. Subprocess workers have their own captured stderr.
 * @param {{ isWorkspaceLoad: boolean }} ctx
 * @param {{ path: string; version: string | null; packageVersion: string; stale: boolean; builtFromOtherSources: boolean }} addon
 * @param {{ write?: (text: string) => void; state?: { reported: boolean } }} [deps]
 * @returns {boolean}
 */
export function reportStaleWorkspaceAddon(ctx, addon, deps = {}) {
	const state = deps.state ?? staleNoticeState;
	if (!ctx.isWorkspaceLoad || !addon.stale || state.reported || !Bun.isMainThread) return false;
	state.reported = true;
	try {
		(deps.write ?? (text => fs.writeSync(2, text)))(staleWorkspaceAddonNotice(addon));
	} catch {
		// stderr unavailable; missing-export diagnostics still identify the addon.
	}
	return true;
}

/**
 * Install the addon's bounded Tokio runtime now that `dlopen` has returned and
 * the dynamic-loader lock is released. The Rust `#[module_init]` deliberately
 * does NOT build the runtime — spawning worker threads under the loader lock
 * deadlocks on some hosts — so it exposes `__ompInstallTokioRuntime` for the
 * loader to call once, before any async native runs. Best-effort: older addons
 * predating this export simply fall back to napi-rs's default runtime.
 */
function installNativeTokioRuntime(bindings) {
	const install = bindings.__ompInstallTokioRuntime;
	if (typeof install !== "function") return;
	try {
		install();
		startupMarker("native:tokioRuntime:installed");
	} catch (err) {
		startupMarker(`native:tokioRuntime:failed:${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * Point the addon at `<nativesDir>/grammars`, where the agent downloads the
 * tree-sitter grammars that load as WebAssembly on demand (pi-utils
 * `getNativeGrammarsDir()` resolves the same path). Cache cleanup never
 * touches it: it removes only addon cache directories. Older addons
 * predating the export link every grammar and need no directory.
 */
function configureGrammarDir(bindings, nativesDir) {
	const setGrammarDir = bindings.__ompSetGrammarDir;
	if (typeof setGrammarDir === "function") setGrammarDir(path.join(nativesDir, "grammars"));
}


/**
 * Paths a compiled binary loads its addon from, in order: this build's
 * `<version>/embedded-<sha256>/<filename>` for each embedded addon it tries
 * (the shared `versionedDir/<filename>` path is never probed then), else the
 * shared one. The last path always holds `addonFilename`.
 */
function compiledAddonPaths(ctx) {
	const embedded = matchingEmbeddedAddonFiles(ctx);
	if (!embedded) return [path.join(ctx.versionedDir, ctx.addonFilename)];
	return [embedded.primary, embedded.fallback]
		.filter(Boolean)
		.map(file => embeddedAddonPath(ctx.versionedDir, file));
}

function buildHelpMessage(ctx) {
	if (ctx.isCompiledBinary) {
		const targetPaths = compiledAddonPaths(ctx);
		// A release publishes only `addonFilename`, the x86-64-v2 addon, so the download goes to its path.
		const targetPath = targetPaths.at(-1);
		const downloadUrl = `https://github.com/can1357/oh-my-pi/releases/latest/download/${ctx.addonFilename}`;
		return (
			`The compiled binary should extract:\n${targetPaths.map(target => `  ${target}`).join("\n")}\n\n` +
			`If missing, delete ${ctx.versionedDir} and re-run, or download manually:\n` +
			`  curl -fsSL "${downloadUrl}" -o "${targetPath}"`
		);
	}
	return (
		"If installed via npm/bun, try reinstalling: bun install @oh-my-pi/pi-natives\n" +
		"If developing locally, build with: bun --cwd=packages/natives run build\n" +
		"Explicit targets: bun scripts/bazel-natives.ts <target> --dest packages/natives/native"
	);
}

/**
 * Initialize the loader context: resolves every path and policy decision once
 * so the inner load loop stays a pure dlopen/validate pipeline. Called from
 * `loadNative()` rather than at module scope so importing pure helpers from
 * this file doesn't trigger filesystem probes.
 */
/**
 * @param {{ nativeDir?: string; platform?: NodeJS.Platform | string; isCompiledBinary?: boolean; leafPackageDir?: string | null }} [overrides]
 */
export function initLoaderContext(overrides = {}) {
	const platform = overrides.platform ?? process.platform;
	const platformTag = `${platform}-${process.arch}`;
	const packageVersion = packageJson.version;
	const nativeDir = overrides.nativeDir ?? path.join(import.meta.dir, "..", "native");
	const execDir = path.dirname(process.execPath);
	const nativesDir = getNativesDir();
	const userDataDir =
		platform === "win32"
			? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "omp")
			: path.join(os.homedir(), ".local", "bin");

	const isCompiledBinary =
		overrides.isCompiledBinary ??
		detectCompiledBinary({
			embeddedAddon,
			env: process.env,
			importMetaUrl: import.meta.url,
		});
	// Only a compiled binary that embeds a modern addon has two addons to choose
	// between; every other load keeps its one `addonFilename` and reads no CPU flags.
	const selectedVariant = isCompiledBinary && embeddedAddon?.modern ? resolveCpuVariant() : null;
	const normalizedNativeDir = platform === "win32" ? nativeDir.toLowerCase() : nativeDir;
	// A published core manifest declares its platform leaf in `optionalDependencies`; a
	// checkout does not. A release copied into bun's install cache has no `node_modules`
	// segment, so the path alone cannot tell it from a checkout (issue #8901).
	const isWorkspaceLoad =
		!isCompiledBinary &&
		!packageJson.optionalDependencies?.[`@oh-my-pi/pi-natives-${platformTag}`] &&
		!normalizedNativeDir.includes("\\node_modules\\") &&
		!normalizedNativeDir.includes("/node_modules/");
	const addonFilename = `pi_natives.${platformTag}.node`;
	const leafPackageDir =
		isCompiledBinary || isWorkspaceLoad
			? null
			: overrides.leafPackageDir === undefined
				? resolveLeafPackageDir(platformTag, addonFilename)
				: overrides.leafPackageDir;
	// A Windows install stages the addons its leaf package records, with their digest,
	// in its package.json; a leaf that records none is loaded where it is installed,
	// never from a directory another install could have filled.
	const stagedAddons =
		leafPackageDir && shouldStageNodeModulesAddon({ platform, isCompiledBinary, nativeDir: normalizedNativeDir })
			? readPackageAddons(leafPackageDir)
			: null;
	const stageFromNodeModules = stagedAddons !== null;
	// Compiled addons retain their SHA-isolated embedded path below the version.
	// Windows package installs use the leaf's build-time digest for staging.
	const addonDigest = stagedAddons?.digest;
	const versionedDir = path.join(
		nativesDir,
		addonDigest ? `${packageVersion}-${addonDigest.slice(0, BUILD_DIGEST_PREFIX_LENGTH)}` : packageVersion,
	);

	const candidates = resolveLoaderCandidates({
		addonFilename,
		isCompiledBinary,
		stageFromNodeModules,
		nativeDir,
		leafPackageDir,
		execDir,
		versionedDir,
		userDataDir,
	});

	// Release validation compares `__piNativesBuildVersion()` — the version the
	// build pipeline stamps into the addon after linking
	// (`scripts/stamp-native-version.ts`) — with `package.json#version`, so a
	// `.node` from a different release is rejected at load time instead of
	// surfacing later as a silent `<sym> is not a function` crash from a
	// Windows locked-file update.

	return {
		platformTag,
		packageVersion,
		nativeDir,
		leafPackageDir,
		versionedDir,
		isCompiledBinary,
		stageFromNodeModules,
		addonFilename,
		stagedAddons,
		selectedVariant,
		candidates,
		isWorkspaceLoad,
		nativesDir,
	};
}

/**
 * Exports of each `.node` file this copy of the loader opened, by the path it
 * was opened at.
 * @type {Map<string, Record<string, unknown>>}
 */
const openedAddons = new Map();

/**
 * Open one `.node` addon and return its exports, as `require` does for a
 * `.node` file. `process.dlopen` rather than `require`: Bun's `require` cannot
 * load any module from a path that contains `?` (it reads the path cut at the
 * `?`), and the addon's directory follows `HOME`, `PI_NATIVES_DIR` or the
 * install location, so it can hold one. `dlopen` takes the path as it is.
 *
 * Like `require`, it opens a file once and then returns the same exports:
 * `loadNative()` runs again on every call of the lazy entrypoints
 * (`clipboard.js`, `desktop.js`, …), and a second `dlopen` of the file runs the
 * addon's init again, which makes new classes that `instanceof` against the
 * first ones fails.
 * @param {string} candidate
 * @returns {Record<string, unknown>}
 */
export function openNativeAddon(candidate) {
	const opened = openedAddons.get(candidate);
	if (opened) return opened;
	const addonModule = { exports: {} };
	process.dlopen(addonModule, candidate);
	openedAddons.set(candidate, addonModule.exports);
	return addonModule.exports;
}

<<<<<<< HEAD
const WASM_FILENAME = "pi_natives.wasm32-wasip1.wasm";

/**
 * Load the prebuilt WebAssembly addon synchronously when the caller forces the
 * WASI target and the artifact sits beside this loader.
 * @param {{ packageVersion: string }} ctx
 * @param {string[]} errors
 * @returns {Record<string, unknown> | null}
 */
function maybeLoadWasm(ctx, errors) {
	const forced = process.env.PI_NATIVES_WASM === "1" || process.env.NAPI_RS_FORCE_WASI === "true";
	if (!forced) return null;
	const wasmPath = path.join(import.meta.dir, WASM_FILENAME);
	if (!fs.existsSync(wasmPath)) return null;
	try {
		startupMarker(`native:wasm:${WASM_FILENAME}`);
		// Resolve lazily with a non-literal filename so Bun client bundles and
		// compiled `omp` binaries package zero bytes of wasm.js / @emnapi/*.
		const wasmLoaderPath = path.join(import.meta.dir, ["wasm", "js"].join("."));
		const { initWasmSync } = createRequire(import.meta.url)(wasmLoaderPath);
		const bindings = initWasmSync(fs.readFileSync(wasmPath));
		loadedAddon = {
			path: "wasm32-wasip1",
			version: bindingsReleaseVersion(bindings),
			packageVersion: ctx.packageVersion,
			stale: false,
		};
		startupMarker("native:loadNative:done");
		return bindings;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		errors.push(`${wasmPath}: ${message}`);
		return null;
	}
}

||||||| 571236a1085b
=======
/**
 * Restore only this build's own cached candidate after a cleanup claimed its
 * directory between the size check and dlopen. Ordinary candidates never retry.
 */
function restoreCachedAddon(ctx, file, errors, candidate) {
	if (io.existsSync(candidate)) return true;
	if (file && candidate === embeddedAddonPath(ctx.versionedDir, file)) {
		maybeExtractEmbeddedAddon(ctx, file, errors);
	} else if (ctx.stageFromNodeModules && candidate === path.join(ctx.versionedDir, ctx.addonFilename)) {
		maybeStageNodeModulesAddon(ctx, errors);
	} else {
		return false;
	}
	return io.existsSync(candidate);
}

/** Load, validate, and initialize the native addon. */
>>>>>>> 899836acd5f0
export function loadNative() {
	startupMarker("native:loadNative:start");
	const ctx = initLoaderContext();

	const errors = [];
<<<<<<< HEAD
	const wasmBindings = maybeLoadWasm(ctx, errors);
	if (wasmBindings) return wasmBindings;
	const embeddedFile = matchingEmbeddedAddonFile(ctx);
	const embeddedCandidate = maybeExtractEmbeddedAddon(ctx, embeddedFile, errors);
||||||| 571236a1085b
	const embeddedFile = matchingEmbeddedAddonFile(ctx);
	const embeddedCandidate = maybeExtractEmbeddedAddon(ctx, embeddedFile, errors);
=======
	const embedded = matchingEmbeddedAddonFiles(ctx);
	const probeFiles = embedded ? [embedded.primary, embedded.fallback].filter(Boolean) : [];
	// Every addon the build embeds keeps its extraction, whichever this start chose: a start under
	// `baseline` must not reclaim the modern addon a later start on this machine loads.
	const keepHashes = embedded
		? [embeddedAddon.file, embeddedAddon.modern].filter(Boolean).map(file => file.sha256)
		: [];
	const embeddedCandidate = maybeExtractEmbeddedAddon(ctx, embedded?.primary ?? null, errors);
	// Extracted only after the modern addon failed, so a start that loads the modern addon writes one file, not two.
	const fallbackCandidate = embedded?.fallback ? embeddedAddonPath(ctx.versionedDir, embedded.fallback) : null;
>>>>>>> 899836acd5f0
	const stagedCandidate = embeddedCandidate ? null : maybeStageNodeModulesAddon(ctx, errors);
	const runtimeCandidates = resolveRuntimeCandidates({
		candidates: ctx.candidates,
		versionedDir: ctx.versionedDir,
		hasEmbedded: embedded !== null,
		embedded: [embeddedCandidate, fallbackCandidate].filter(Boolean),
		staged: stagedCandidate,
	});
	const load = candidate => {
		startupMarker(`native:require:${path.basename(candidate)}`);
		const bindings = openNativeAddon(candidate);
		validateLoadedBindings(ctx, bindings, candidate);
		installNativeTokioRuntime(bindings);
		configureGrammarDir(bindings, ctx.nativesDir);
		if (loadedAddon?.path !== candidate) loadedAddon = describeLoadedAddon(bindings, candidate, ctx);
		reportStaleWorkspaceAddon(ctx, loadedAddon);
		if (Bun.isMainThread) {
			cleanupStaleNativeVersions({ nativesDir: ctx.nativesDir, currentDir: ctx.versionedDir });
			if (keepHashes.length > 0) pruneStaleEmbeddedAddons({ targetDir: ctx.versionedDir, keepHashes });
		}
		startupMarker("native:loadNative:done");
		return bindings;
	};

	for (const candidate of runtimeCandidates) {
		if (candidate === fallbackCandidate && !maybeExtractEmbeddedAddon(ctx, embedded.fallback, errors)) continue;
		try {
<<<<<<< HEAD
			startupMarker(`native:require:${path.basename(candidate)}`);
			const bindings = openNativeAddon(candidate);
			validateLoadedBindings(ctx, bindings, candidate);
			installNativeTokioRuntime(bindings);
			configureGrammarDir(bindings, ctx.nativesDir);
			loadedAddon = describeLoadedAddon(bindings, candidate, ctx);
			// Only the launched binary prunes: after a rebuild, a worker of a
			// still-running session re-enters the older build's loader, whose
			// "other builds" include the binary now on disk. Workers would also
			// repeat the in-use probes (an `lsof` spawn per stale version on macOS).
			if (workerThreads.isMainThread) {
				cleanupStaleNativeVersions({ nativesDir: ctx.nativesDir, currentVersion: ctx.packageVersion });
				if (embeddedFile) pruneStaleEmbeddedAddons({ targetDir: ctx.versionedDir, keepHash: embeddedFile.hash });
			}
			startupMarker("native:loadNative:done");
			return bindings;
||||||| 571236a1085b
			startupMarker(`native:require:${path.basename(candidate)}`);
			const bindings = openNativeAddon(candidate);
			validateLoadedBindings(ctx, bindings, candidate);
			installNativeTokioRuntime(bindings);
			configureGrammarDir(bindings, ctx.nativesDir);
			loadedAddon = describeLoadedAddon(bindings, candidate, ctx);
			// Only the launched binary prunes: after a rebuild, a worker of a
			// still-running session re-enters the older build's loader, whose
			// "other builds" include the binary now on disk. Workers would also
			// repeat the in-use probes (an `lsof` spawn per stale version on macOS).
			if (Bun.isMainThread) {
				cleanupStaleNativeVersions({ nativesDir: ctx.nativesDir, currentVersion: ctx.packageVersion });
				if (embeddedFile) pruneStaleEmbeddedAddons({ targetDir: ctx.versionedDir, keepHash: embeddedFile.hash });
			}
			startupMarker("native:loadNative:done");
			return bindings;
=======
			return load(candidate);
>>>>>>> 899836acd5f0
		} catch (err) {
			let failure = err;
			const file = probeFiles.find(own => candidate === embeddedAddonPath(ctx.versionedDir, own)) ?? null;
			// Retry this build's own cached candidate once after an open failure, even
			// if cleanup put it back before the catch. Other errors must still surface.
			if (
				(file || (ctx.stageFromNodeModules && candidate === path.join(ctx.versionedDir, ctx.addonFilename))) &&
				(failure?.code === "ERR_DLOPEN_FAILED" || failure?.code === "MODULE_NOT_FOUND") &&
				restoreCachedAddon(ctx, file, errors, candidate)
			) {
				try {
					return load(candidate);
				} catch (retryErr) {
					failure = retryErr;
				}
			}
			const message = failure instanceof Error ? failure.message : String(failure);
			errors.push(`${candidate}: ${message}`);
		}
	}

	if (!SUPPORTED_PLATFORMS.includes(ctx.platformTag)) {
		throw new Error(
			`Unsupported platform: ${ctx.platformTag}\n` +
				`Supported platforms: ${SUPPORTED_PLATFORMS.join(", ")}\n` +
				"If you need support for this platform, please open an issue.",
		);
	}
	const details = errors.map(error => `- ${error}`).join("\n");
	const target = ctx.selectedVariant ? `${ctx.platformTag} (${ctx.selectedVariant})` : ctx.platformTag;
	throw new Error(
		`Failed to load pi_natives native addon for ${target}.\n\nTried:\n${details}\n\n${buildHelpMessage(ctx)}`,
	);
}
