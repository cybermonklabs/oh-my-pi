import type * as nodeFs from "node:fs";

export interface EmbeddedAddonFile {
	/** Basename of the extracted `.node` file. */
	filename: string;
	/** Decompressed addon size in bytes. */
	size: number;
	/** SHA-256 of the decompressed addon; identifies its `embedded-<sha256>/` path. */
	sha256: string;
	/** Embedded zstd frame holding the addon bytes. */
	zstdPath: string;
}

export interface EmbeddedAddon {
	platformTag: string;
	version: string;
	/** The one addon this binary embeds. */
	file: EmbeddedAddonFile;
}

export interface DetectCompiledBinaryInput {
	embeddedAddon: EmbeddedAddon | null | undefined;
	env: Record<string, string | undefined>;
	importMetaUrl: string | null | undefined;
}

export function detectCompiledBinary(input: DetectCompiledBinaryInput): boolean;
export interface ShouldStageNodeModulesAddonInput {
	platform: NodeJS.Platform | string;
	isCompiledBinary: boolean;
	nativeDir: string;
}

export function shouldStageNodeModulesAddon(input: ShouldStageNodeModulesAddonInput): boolean;

export interface ResolveLoaderCandidatesInput {
	/** `pi_natives.<platform>-<arch>.node`. */
	addonFilename: string;
	isCompiledBinary: boolean;
	stageFromNodeModules?: boolean;
	nativeDir: string;
	leafPackageDir?: string | null;
	execDir: string;
	versionedDir: string;
	userDataDir: string;
}

export function resolveLoaderCandidates(input: ResolveLoaderCandidatesInput): string[];

export interface InitLoaderContextOverrides {
	nativeDir?: string;
	platform?: NodeJS.Platform | string;
	isCompiledBinary?: boolean;
	leafPackageDir?: string | null;
}

/**
 * The addons a native leaf package records in its package.json (`nativeAddons`), written
 * when the package is built by `scripts/gen-npm-packages.ts`.
 */
export interface PackageAddons {
	/** SHA-256 over every file's name and `sha256`, hex; names the staging directory. */
	digest: string;
	files: { filename: string; size: number; sha256: string }[];
}

export interface NativeLoaderContext {
	platformTag: string;
	packageVersion: string;
	nativeDir: string;
	leafPackageDir: string | null;
	/**
	 * `<nativesDir>/<version>`, with each compiled build isolated below it in
	 * `embedded-<sha256>/`; Windows packages stage in `<version>-<leaf digest prefix>`.
	 */
	versionedDir: string;
	isCompiledBinary: boolean;
	/** A Windows `node_modules` install whose leaf package records its addons. */
	stageFromNodeModules: boolean;
	addonFilename: string;
	/** The leaf's build-time addon records, or null when nothing is staged. */
	stagedAddons: PackageAddons | null;
	candidates: string[];
	isWorkspaceLoad: boolean;
	nativesDir: string;
}

export function initLoaderContext(overrides?: InitLoaderContextOverrides): NativeLoaderContext;

export interface NativeCacheHolders {
	/** PIDs mapping (Linux) or holding open (macOS) a file under the directory. */
	holders: number[];
	/** False when the macOS `lsof` probe failed or warned; processes Linux refuses to show are not counted. */
	complete: boolean;
}

/** Ask the kernel which processes hold files under `dir`; always empty and complete on Windows. */
export function nativeCacheHolders(dir: string): NativeCacheHolders;

/** Whether a cache directory may still be in use; cleanup keeps it when true. Defaults to the kernel probe. */
export type NativeCacheInUse = (dir: string) => boolean;

export interface CleanupStaleNativeVersionsInput {
	nativesDir: string;
	/** This process's version or leaf-build directory; never removed. */
	currentDir: string;
	inUse?: NativeCacheInUse;
}

/** Reclaim cache directories idle for a day and not held by a running process. */
export function cleanupStaleNativeVersions(input: CleanupStaleNativeVersionsInput): string[];

/** Create an addon cache directory and mark it used now. */
export function prepareNativeVersionDir(versionedDir: string): void;

/** Replace cache file calls in this module instance only; undefined restores node:fs. */
export function __setAddonFileIoForTests(replacement: Partial<typeof nodeFs> | undefined): void;

export interface ExtractEmbeddedAddonInput {
	file: EmbeddedAddonFile;
	targetDir: string;
}

/**
 * Verify and durably publish one addon to its `embedded-<sha256>/<filename>`
 * path. A complete cached copy remains usable on a read-only cache.
 * Returns the path written, or null when an existing copy was reused.
 */
export function extractEmbeddedAddon(input: ExtractEmbeddedAddonInput): string | null;

/** This build's isolated extraction path below targetDir. */
export function embeddedAddonPath(targetDir: string, file: EmbeddedAddonFile): string;

/** Verify and durably stage the leaf addon; append failures to errors. */
export function maybeStageNodeModulesAddon(ctx: NativeLoaderContext, errors: string[]): string | null;

export interface PruneStaleEmbeddedAddonsInput {
	targetDir: string;
	/** SHA-256 of the current addon, whose directory is kept. */
	keepHash: string;
	inUse?: NativeCacheInUse;
}

/** Reclaim other builds' embedded directories idle for a day and not in use. */
export function pruneStaleEmbeddedAddons(input: PruneStaleEmbeddedAddonsInput): string[];

export interface ResolveRuntimeCandidatesInput {
	candidates: string[];
	versionedDir: string;
	/** True when the binary embeds an addon for this platform and version. */
	hasEmbedded: boolean;
	/** This build's extracted hash-path candidate, probed first. */
	embedded: string | null;
	staged: string | null;
}

/** `loadNative`'s probe order; drops the shared `versionedDir/<filename>` paths when `hasEmbedded`. */
export function resolveRuntimeCandidates(input: ResolveRuntimeCandidatesInput): string[];

export interface ValidateLoadedBindingsContext {
	isWorkspaceLoad: boolean;
	packageVersion: string;
}

export function validateLoadedBindings(
	ctx: ValidateLoadedBindingsContext,
	bindings: Record<string, unknown>,
	candidate: string,
): void;

/** Identity of the addon `loadNative()` returned, for missing-export diagnostics. */
export interface NativeAddonStatus {
	/** Absolute path of the loaded `.node`. */
	path: string;
	/** Release the loaded addon reports (post-link stamp or legacy sentinel), or `null` when unidentified. */
	version: string | null;
	/** `package.json#version` of the loader that loaded it. */
	packageVersion: string;
	/**
	 * True when the addon carries a different release than this package, or (on a workspace
	 * load) {@link NativeAddonStatus.builtFromOtherSources}.
	 */
	stale: boolean;
	/**
	 * True on a workspace load whose addon, of this release, was built from Rust sources other
	 * than the checkout's, as the build's `<addon>.sources.json` record shows. False without a
	 * record, and on every other load.
	 */
	builtFromOtherSources: boolean;
}

export interface DescribeLoadedAddonContext {
	packageVersion: string;
	isWorkspaceLoad: boolean;
	/** `<checkout>/packages/natives/native` on a workspace load. */
	nativeDir: string;
}

/** The identity `loadNative()` records for the addon it loaded from `candidate`. */
export function describeLoadedAddon(
	bindings: Record<string, unknown>,
	candidate: string,
	ctx: DescribeLoadedAddonContext,
): NativeAddonStatus;

/** The addon behind this process's exports; `null` before a successful load. */
export function nativeAddonStatus(): NativeAddonStatus | null;

/**
 * Stub for an export the addon does not provide: `undefined` on a current
 * addon, a throwing function on a stale one.
 */
export function missingNativeExport(
	symbolName: string,
	addon?: NativeAddonStatus | null,
): (() => never) | undefined;

/**
 * Stub for a class the addon does not provide: `undefined` on a current addon,
 * a class whose constructor throws on a stale one.
 */
export function missingNativeClass(
	symbolName: string,
	addon?: NativeAddonStatus | null,
): (new (...args: unknown[]) => never) | undefined;

/** Actionable text for {@link missingNativeExport}. */
export function missingNativeExportMessage(symbolName: string, addon?: NativeAddonStatus | null): string;

/** Workspace-addon provenance notice, including its sources record when available. */
export function staleWorkspaceAddonNotice(addon: NativeAddonStatus): string;

/** Report a stale workspace addon once, on the main thread only. */
export function reportStaleWorkspaceAddon(
	ctx: { isWorkspaceLoad: boolean },
	addon: NativeAddonStatus,
	deps?: { write?: (text: string) => void; state?: { reported: boolean } },
): boolean;

/** Open a path verbatim with process.dlopen, reusing that path's exports. */
export function openNativeAddon(candidate: string): Record<string, unknown>;

/** Load the addon, restoring this build's cache once if cleanup claimed it during startup. */
export function loadNative(): Record<string, unknown>;
