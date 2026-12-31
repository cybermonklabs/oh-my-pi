/**
 * MarketplaceManager — orchestrates registry, fetcher, resolver, and cache.
 *
 * Constructor takes explicit paths for testability (same pattern as registry.ts).
 * The `clearPluginRootsCache` dependency is injected so callers can provide
 * the real `clearClaudePluginRootsCache` while tests supply a counter stub.
 */

import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { isDeveloperPluginStateInTestRunner, isEnoent, isRecord, logger, pathIsWithin } from "@oh-my-pi/pi-utils";
import { expandTilde } from "../../../tools/path-utils";
import { publishPluginDirectoryLink } from "../directory-link";
import { normalizePluginRuntimeConfig, writePluginRuntimeConfig } from "../runtime-config";
import type { PluginRuntimeConfig } from "../types";

import {
	cachePlugin,
	getCachedPluginPath,
	getCachedPluginPrefix,
	getLogicalCachePath,
	getPublishedCacheVersion,
	isValidVersionForCache,
	listPublishedCachePaths,
} from "./cache";
import {
	classifySource,
	fetchMarketplace,
	parseMarketplaceCatalog,
	promoteCloneToCache,
	pruneAbandonedMarketplaceClones,
} from "./fetcher";
import {
	addInstalledPlugin,
	addMarketplaceEntry,
	getInstalledPlugin,
	getMarketplaceEntry,
	getProjectRegistriesIndexPath,
	readInstalledPluginsRegistry,
	readMarketplacesRegistry,
	removeInstalledPlugin,
	removeMarketplaceEntry,
	writeInstalledPluginsRegistry,
	writeMarketplacesRegistry,
	writeProjectRegistriesIndex,
} from "./registry";
import { resolvePluginSource, validatePluginSource } from "./source-resolver";
import type {
	InstalledPluginEntry,
	InstalledPluginSummary,
	InstalledPluginsRegistry,
	MarketplaceCatalog,
	MarketplacePluginEntry,
	MarketplaceRegistryEntry,
} from "./types";
import { buildPluginId, nameSegmentCollisionKey, parsePluginId } from "./types";

const RUNTIME_PACKAGE_NAME_RE = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._~-]*$/;
const MAX_RUNTIME_PACKAGE_NAME_LENGTH = 214;

/** Returns a bare runtime package name, throwing for invalid names or versioned specs. */
export function assertRuntimePackageName(name: string): string {
	if (name.length > MAX_RUNTIME_PACKAGE_NAME_LENGTH || !RUNTIME_PACKAGE_NAME_RE.test(name)) {
		throw new Error(`Invalid marketplace plugin package name: ${JSON.stringify(name)}`);
	}
	return name;
}

function runtimePackagePath(root: string, packageName: string): string {
	return path.resolve(root, "node_modules", assertRuntimePackageName(packageName));
}

type PluginScope = "user" | "project";

interface RuntimePublication {
	linkPath: string;
	replaceDirectory: boolean;
	oldNames: string[];
	retiredTargets: Set<string>;
}

interface InstallPublication {
	packageName: string;
	version: string;
	cachePrefix: string;
	runtime: RuntimePublication;
	shared?: { scope: PluginScope; path: string; runtime: RuntimePublication; entries: InstalledPluginEntry[] };
}

async function readOptionalObject(filePath: string): Promise<Record<string, unknown> | undefined> {
	try {
		const value: unknown = await Bun.file(filePath).json();
		if (!isRecord(value)) throw new Error(`Invalid plugin state: ${filePath}`);
		return value;
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

async function readRuntimeConfigForPublication(lockPath: string): Promise<PluginRuntimeConfig> {
	const raw = await readOptionalObject(lockPath);
	if ((raw?.plugins != null && !isRecord(raw.plugins)) || (raw?.settings != null && !isRecord(raw.settings))) {
		throw new Error(`Invalid plugin runtime lock: ${lockPath}`);
	}
	return normalizePluginRuntimeConfig((raw ?? {}) as Partial<PluginRuntimeConfig>);
}

async function readProjectRegistryPaths(indexPath: string): Promise<string[]> {
	const index = await readOptionalObject(indexPath).catch((cause: unknown) => {
		throw new Error(`Could not read plugin project index: ${indexPath}`, { cause });
	});
	if (!index) return [];
	const { registries } = index;
	if (!Array.isArray(registries) || registries.some(file => typeof file !== "string" || !path.isAbsolute(file))) {
		throw new Error(`Invalid plugin project index: ${indexPath}`);
	}
	return registries;
}

async function lstatIfExists(filePath: string) {
	try {
		return await fs.lstat(filePath, { bigint: true });
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
	return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

async function readRuntimeLinkTarget(linkPath: string, stat: BigIntStats | undefined): Promise<string | undefined> {
	if (stat?.isSymbolicLink()) {
		return path.resolve(path.dirname(linkPath), await fs.readlink(linkPath));
	}
}

async function runtimeTargetIsOwned(
	target: string,
	registeredPaths: ReadonlySet<string>,
	cachePrefix: string,
): Promise<boolean> {
	if (registeredPaths.has(target)) return true;
	// A killed writer can leave a complete published copy linked before its registry update.
	if (getPublishedCacheVersion(cachePrefix, target) !== undefined) {
		return (await lstatIfExists(target))?.isDirectory() === true;
	}
	const targetKey = target.toLowerCase();
	for (const previous of registeredPaths) {
		if (previous.toLowerCase() !== targetKey) continue;
		if (sameFile(await lstatIfExists(previous), await lstatIfExists(target))) return true;
	}
	return false;
}

async function collectInstalledCacheReferences(registryPath: string, referenced: Set<string>): Promise<boolean> {
	const registry = await readOptionalObject(registryPath);
	const plugins = registry?.plugins;
	if (registry && (typeof registry.version !== "number" || !isRecord(plugins))) {
		throw new Error(`Invalid installed plugin registry: ${registryPath}`);
	}
	let live = false;
	for (const entries of Object.values(plugins ?? {})) {
		if (!Array.isArray(entries)) throw new Error(`Invalid installed plugin entries: ${registryPath}`);
		for (const entry of entries) {
			if (!isRecord(entry) || typeof entry.installPath !== "string" || !path.isAbsolute(entry.installPath)) {
				throw new Error(`Invalid installed plugin path: ${registryPath}`);
			}
			live = true;
			referenced.add(entry.installPath);
		}
	}
	const root = path.dirname(registryPath);
	const config = await readRuntimeConfigForPublication(path.join(root, "omp-plugins.lock.json"));
	const nodeModules = path.resolve(root, "node_modules");
	for (const name of Object.keys(config.plugins)) {
		// A lock can also contain generic linked plugins, not just marketplace packages.
		const linkPath = path.resolve(nodeModules, name);
		const relative = path.relative(nodeModules, linkPath);
		if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			throw new Error(`Plugin runtime lock key escapes node_modules: ${JSON.stringify(name)}`);
		}
		const target = await readRuntimeLinkTarget(linkPath, await lstatIfExists(linkPath));
		if (target === undefined) continue;
		live = true;
		referenced.add(target);
	}
	return live;
}

async function directoryIdentity(filePath: string): Promise<string | undefined> {
	try {
		const stat = await fs.stat(filePath, { bigint: true });
		return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined;
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

// ── Options ──────────────────────────────────────────────────────────────────

export interface MarketplaceManagerOptions {
	marketplacesRegistryPath: string;
	installedRegistryPath: string;
	/**
	 * Path to the project-scoped installed_plugins.json.
	 * Required when installPlugin / uninstallPlugin is called with scope: "project".
	 * Resolved by resolveActiveProjectRegistryPath(cwd) in callers.
	 */
	projectInstalledRegistryPath?: string;
	marketplacesCacheDir: string;
	pluginsCacheDir: string;
	/** Injected for testing; production callers pass clearClaudePluginRootsCache.
	 *  Receives any additional file paths that should also be invalidated from the fs cache.
	 */
	clearPluginRootsCache?: (extraPaths?: readonly string[]) => void;
}

export type VersionChange = "upgrade" | "reinstall" | "downgrade";

/**
 * How moving an installed plugin from `from` to `to` counts. Newer semver is an upgrade; any other
 * pair of different non-semver tags also counts as an upgrade, since their order is unknown.
 */
export function classifyVersionChange(from: string, to: string): VersionChange {
	if (to === from) return "reinstall";
	try {
		const order = Bun.semver.order(to, from);
		return order > 0 ? "upgrade" : order < 0 ? "downgrade" : "reinstall";
	} catch {
		return "upgrade";
	}
}

// ── Manager ──────────────────────────────────────────────────────────────────

type InstallValidation = {
	force: boolean;
	scope: "user" | "project";
	registryPath: string;
	marketplaceClonePath: string;
	catalog: MarketplaceCatalog;
	pluginEntry: MarketplacePluginEntry;
	pluginId: string;
	existing: InstalledPluginEntry[] | undefined;
	/** The plugin's source directory when it is already on disk; `undefined` for a source a real install must fetch. */
	sourcePath: string | undefined;
	/** The target scope's installed-plugins registry, as read for the checks above. */
	instReg: InstalledPluginsRegistry;
};

export class MarketplaceManager {
	#opts: MarketplaceManagerOptions;

	constructor(options: MarketplaceManagerOptions) {
		this.#opts = options;
	}

	// Invalidate fs caches for all registry paths the manager writes, then clear plugin roots.
	#clearCache(): void {
		const extra = this.#opts.projectInstalledRegistryPath
			? ([this.#opts.projectInstalledRegistryPath] as readonly string[])
			: undefined;
		this.#opts.clearPluginRootsCache?.(extra);
	}

	// ── Marketplace lifecycle ─────────────────────────────────────────────────

	async addMarketplace(source: string): Promise<MarketplaceRegistryEntry> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);

		const { catalog, clonePath } = await fetchMarketplace(source, this.#opts.marketplacesCacheDir);

		const catalogKey = nameSegmentCollisionKey(catalog.name);
		const existingName = reg.marketplaces.find(m => nameSegmentCollisionKey(m.name) === catalogKey)?.name;
		if (existingName) {
			if (clonePath) {
				await fs.rm(clonePath, { recursive: true, force: true }).catch(() => {});
			}
			if (existingName === catalog.name) {
				throw new Error(`Marketplace "${catalog.name}" already exists`);
			}
			throw new Error(
				`Marketplace "${catalog.name}" conflicts with existing marketplace "${existingName}" on case-insensitive filesystems`,
			);
		}

		// Promote the temp clone to its final cache location now that we know it's not a duplicate.
		if (clonePath) {
			await promoteCloneToCache(clonePath, this.#opts.marketplacesCacheDir, catalog.name);
		}

		const sourceType = classifySource(source);
		const normalizedSource = sourceType === "local" ? path.resolve(expandTilde(source)) : source;

		const catalogPath = path.resolve(
			expandTilde(path.join(this.#opts.marketplacesCacheDir, catalog.name, "marketplace.json")),
		);

		// Persist the fetched catalog so subsequent reads don't require re-fetching.
		await Bun.write(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

		const now = new Date().toISOString();
		const entry: MarketplaceRegistryEntry = {
			name: catalog.name,
			sourceType,
			sourceUri: normalizedSource,
			catalogPath,
			addedAt: now,
			updatedAt: now,
		};

		const updated = addMarketplaceEntry(reg, entry);
		await writeMarketplacesRegistry(this.#opts.marketplacesRegistryPath, updated);

		logger.debug("Marketplace added", { name: catalog.name, sourceType });
		return entry;
	}

	async removeMarketplace(name: string): Promise<void> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		// removeMarketplaceEntry throws if not found — propagate to caller.
		const updated = removeMarketplaceEntry(reg, name);
		await writeMarketplacesRegistry(this.#opts.marketplacesRegistryPath, updated);

		await fs.rm(path.join(this.#opts.marketplacesCacheDir, name), {
			recursive: true,
			force: true,
		});

		logger.debug("Marketplace removed", { name });
	}

	async updateMarketplace(name: string): Promise<MarketplaceRegistryEntry> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		const existing = getMarketplaceEntry(reg, name);
		if (!existing) {
			throw new Error(`Marketplace "${name}" not found`);
		}

		const { catalog, clonePath } = await fetchMarketplace(existing.sourceUri, this.#opts.marketplacesCacheDir);

		// Guard against upstream catalog silently renaming itself — the registry
		// entry is keyed by name, so a drift would corrupt the entry on next read.
		if (catalog.name !== name) {
			if (clonePath) {
				await fs.rm(clonePath, { recursive: true, force: true }).catch(() => {});
			}
			throw new Error(
				`Marketplace catalog name changed from "${name}" to "${catalog.name}". ` +
					`Remove and re-add the marketplace to update.`,
			);
		}

		// Promote the temp clone to its final cache location now that drift check passed.
		if (clonePath) {
			await promoteCloneToCache(clonePath, this.#opts.marketplacesCacheDir, catalog.name);
		}

		// Overwrite the cached catalog and migrate legacy home-relative registry entries. The path is
		// the one the registry stores, which a `bun test` process leaves alone where it leads into the
		// developer's plugin state (see isDeveloperPluginStateInTestRunner).
		const catalogPath = path.resolve(expandTilde(existing.catalogPath));
		if (!isDeveloperPluginStateInTestRunner(catalogPath)) {
			await Bun.write(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
		}

		const updatedEntry: MarketplaceRegistryEntry = {
			...existing,
			catalogPath,
			updatedAt: new Date().toISOString(),
		};

		const updatedReg = {
			...reg,
			marketplaces: reg.marketplaces.map(m => (m.name === name ? updatedEntry : m)),
		};
		await writeMarketplacesRegistry(this.#opts.marketplacesRegistryPath, updatedReg);

		logger.debug("Marketplace updated", { name });
		return updatedEntry;
	}

	async updateAllMarketplaces(): Promise<MarketplaceRegistryEntry[]> {
		const marketplaces = await this.listMarketplaces();
		const results: MarketplaceRegistryEntry[] = [];
		for (const m of marketplaces) {
			const updated = await this.updateMarketplace(m.name);
			results.push(updated);
		}
		return results;
	}

	async listMarketplaces(): Promise<MarketplaceRegistryEntry[]> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		return reg.marketplaces;
	}

	// ── Plugin discovery ──────────────────────────────────────────────────────

	async listAvailablePlugins(marketplace?: string): Promise<MarketplacePluginEntry[]> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);

		if (marketplace !== undefined) {
			const entry = reg.marketplaces.find(m => m.name === marketplace);
			if (!entry) {
				throw new Error(`Marketplace "${marketplace}" not found`);
			}
			const catalog = await this.#readCatalog(entry);
			return catalog.plugins;
		}

		const all: MarketplacePluginEntry[] = [];
		for (const entry of reg.marketplaces) {
			const catalog = await this.#readCatalog(entry);
			all.push(...catalog.plugins);
		}
		return all;
	}

	async getPluginInfo(name: string, marketplace: string): Promise<MarketplacePluginEntry | null> {
		const plugins = await this.listAvailablePlugins(marketplace);
		return plugins.find(p => p.name === name) ?? null;
	}

	// ── Install / uninstall ───────────────────────────────────────────────────

	async #validateInstall(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<InstallValidation> {
		const force = options?.force ?? false;
		const scope = options?.scope ?? "user";
		const registryPath = this.#registryPath(scope);

		const mktReg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		const mktEntry = getMarketplaceEntry(mktReg, marketplace);
		if (!mktEntry) {
			throw new Error(`Marketplace "${marketplace}" not found`);
		}

		const catalog = await this.#readCatalog(mktEntry);
		const pluginEntry = catalog.plugins.find(p => p.name === name);
		if (!pluginEntry) {
			throw new Error(`Plugin "${name}" not found in marketplace "${marketplace}"`);
		}
		if (
			typeof pluginEntry.version === "string" &&
			pluginEntry.version.length > 0 &&
			!isValidVersionForCache(pluginEntry.version)
		) {
			throw new Error(`Invalid version for cache: "${pluginEntry.version}"`);
		}

		const marketplaceClonePath = this.#resolveMarketplaceRoot(mktEntry);
		if (mktEntry.sourceType === "url" && typeof pluginEntry.source === "string") {
			throw new Error(
				`Plugin "${name}" uses a relative source path but marketplace "${marketplace}" was added via URL. ` +
					`Relative sources require a git or local marketplace. Re-add the marketplace using its git URL.`,
			);
		}
		const sourcePath = await validatePluginSource(pluginEntry, {
			marketplaceClonePath,
			catalogMetadata: catalog.metadata,
		});
		await this.#validateEmbeddedConfigPaths(pluginEntry, sourcePath);

		const pluginId = buildPluginId(name, marketplace);
		const instReg = await readInstalledPluginsRegistry(registryPath);
		const existing = getInstalledPlugin(instReg, pluginId);
		if (existing && existing.length > 0 && !force) {
			throw new Error(`Plugin "${pluginId}" is already installed. Use force option to reinstall.`);
		}

		return {
			force,
			scope,
			registryPath,
			catalog,
			marketplaceClonePath,
			pluginEntry,
			pluginId,
			existing,
			sourcePath,
			instReg,
		};
	}

	async validateInstallPlugin(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<void> {
		const validation = await this.#validateInstall(name, marketplace, options);
		if (validation.sourcePath !== undefined) {
			await this.#prepareInstallPublication(validation, name, marketplace, validation.sourcePath);
		}
	}

	async #prepareInstallPublication(
		validation: InstallValidation,
		name: string,
		marketplace: string,
		sourcePath: string,
	): Promise<InstallPublication> {
		const { scope, registryPath, pluginId, existing, instReg, pluginEntry } = validation;
		const packageName = await this.#resolvePluginPackageName(sourcePath, name);
		const version = (await this.#resolveCatalogVersion(pluginEntry, sourcePath)) ?? "0.0.0";
		const logicalPath = getCachedPluginPath(this.#opts.pluginsCacheDir, marketplace, name, version);
		const cachePrefix = path.resolve(getCachedPluginPrefix(this.#opts.pluginsCacheDir, marketplace, name));
		const otherScope = scope === "user" ? "project" : "user";
		const otherPath =
			otherScope === "project" ? this.#opts.projectInstalledRegistryPath : this.#opts.installedRegistryPath;
		const otherReg =
			otherPath && otherPath !== registryPath ? await readInstalledPluginsRegistry(otherPath) : undefined;
		const runtime = await this.#prepareRuntimePublication(
			scope,
			packageName,
			instReg,
			pluginId,
			name,
			cachePrefix,
			existing ?? [],
		);
		this.#assertCachePathAvailable(logicalPath, pluginId, otherReg ? [instReg, otherReg] : [instReg]);
		if (otherReg && otherPath) {
			const entries = (getInstalledPlugin(otherReg, pluginId) ?? []).filter(entry => entry.version === version);
			if (entries.length > 0) {
				const sharedRuntime = await this.#prepareRuntimePublication(
					otherScope,
					packageName,
					otherReg,
					pluginId,
					name,
					cachePrefix,
					entries,
				);
				return {
					packageName,
					version,
					cachePrefix,
					runtime,
					shared: { scope: otherScope, path: otherPath, runtime: sharedRuntime, entries },
				};
			}
		}
		return { packageName, version, cachePrefix, runtime };
	}

	async installPlugin(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<InstalledPluginEntry> {
		const validation = await this.#validateInstall(name, marketplace, options);
		const { scope, registryPath, catalog, marketplaceClonePath, pluginEntry, pluginId, existing } = validation;
		const { dir: sourcePath, tempCloneRoot } = await resolvePluginSource(pluginEntry, {
			marketplaceClonePath,
			catalogMetadata: catalog.metadata,
			tmpDir: os.tmpdir(),
		});

		let plan: InstallPublication;
		let cachePath: string;
		try {
			plan = await this.#prepareInstallPublication(validation, name, marketplace, sourcePath);
			if (scope === "project" || plan.shared?.scope === "project") {
				await readProjectRegistryPaths(getProjectRegistriesIndexPath(this.#opts.installedRegistryPath));
			}
			cachePath = await cachePlugin(
				sourcePath,
				this.#opts.pluginsCacheDir,
				marketplace,
				name,
				plan.version,
				async stagingPath => {
					await this.#writeEmbeddedLspConfig(pluginEntry, stagingPath);
					await this.#writeEmbeddedDapConfig(pluginEntry, stagingPath);
				},
			);
		} finally {
			if (tempCloneRoot) {
				await fs.rm(tempCloneRoot, { recursive: true, force: true }).catch(() => {});
			}
		}

		const { packageName, version, cachePrefix, runtime, shared } = plan;
		const now = new Date().toISOString();
		const wasDisabled = existing?.some(entry => entry.enabled === false);
		const installedEntry: InstalledPluginEntry = {
			scope,
			installPath: cachePath,
			version,
			installedAt: now,
			lastUpdated: now,
			...(wasDisabled ? { enabled: false } : {}),
		};
		if (scope === "project" || shared?.scope === "project") {
			await this.#trackProjectRegistry();
		}

		// Both discovery paths see a complete copy: the runtime link and lock are
		// ready before their registry switches, and old keys survive that switch.
		await this.#publishRuntimePlugin(
			scope,
			runtime,
			packageName,
			cachePath,
			version,
			wasDisabled ? false : undefined,
		);
		const current = await readInstalledPluginsRegistry(registryPath);
		const base = getInstalledPlugin(current, pluginId)?.length ? removeInstalledPlugin(current, pluginId) : current;
		await writeInstalledPluginsRegistry(registryPath, addInstalledPlugin(base, pluginId, installedEntry));
		await this.#dropPreviousRuntimeNames(scope, runtime);

		if (shared) {
			if (shared.runtime.oldNames.length === 0) {
				await this.#publishRuntimeLink(shared.runtime, cachePath);
			} else {
				const entries = getInstalledPlugin(await readInstalledPluginsRegistry(shared.path), pluginId);
				const disabled = entries?.some(entry => entry.version === version && entry.enabled === false);
				await this.#publishRuntimePlugin(
					shared.scope,
					shared.runtime,
					packageName,
					cachePath,
					version,
					disabled ? false : undefined,
				);
			}
			const other = await readInstalledPluginsRegistry(shared.path);
			other.plugins[pluginId] = (getInstalledPlugin(other, pluginId) ?? []).map(entry =>
				entry.version === version ? { ...entry, installPath: cachePath } : entry,
			);
			await writeInstalledPluginsRegistry(shared.path, other);
			await this.#dropPreviousRuntimeNames(shared.scope, shared.runtime);
		}

		// Running sessions and unindexed projects may still hold their same-version copy.
		const retired = runtime.retiredTargets;
		const retained = new Set<string>();
		for (const entry of existing ?? []) {
			(entry.version === version ? retained : retired).add(entry.installPath);
		}
		if (shared) {
			for (const entry of shared.entries) retained.add(entry.installPath);
			for (const target of shared.runtime.retiredTargets) retired.add(target);
		}
		for (const target of retired) {
			if (getPublishedCacheVersion(cachePrefix, target) === version) retired.delete(target);
		}
		await this.#addCopiesOfRetiredVersions(cachePrefix, marketplace, name, retired);
		await this.#removeUnreferencedCachePaths(retired, retained);

		this.#clearCache();
		logger.debug("Plugin installed", { pluginId, version, cachePath });
		return installedEntry;
	}

	async #validateEmbeddedConfigPaths(entry: MarketplacePluginEntry, sourcePath: string | undefined): Promise<void> {
		if (!sourcePath) return;
		await this.#validateEmbeddedConfigPath(entry, sourcePath, "lspServers", entry.lspServers);
		await this.#validateEmbeddedConfigPath(entry, sourcePath, "dapAdapters", entry.dapAdapters);
	}

	async #validateEmbeddedConfigPath(
		entry: MarketplacePluginEntry,
		sourcePath: string,
		field: "lspServers" | "dapAdapters",
		value: unknown,
	): Promise<void> {
		if (typeof value !== "string" || value.length === 0) return;
		const resolved = path.resolve(sourcePath, value);
		if (!pathIsWithin(sourcePath, resolved)) {
			throw new Error(`Plugin "${entry.name}" ${field} path escapes the plugin directory`);
		}
		try {
			const stat = await fs.stat(resolved);
			if (!stat.isFile()) throw new Error("not a file");
		} catch {
			throw new Error(`Plugin "${entry.name}" ${field} file does not exist`);
		}
	}

	async #writeEmbeddedLspConfig(entry: MarketplacePluginEntry, cachePath: string): Promise<void> {
		const lspServers = entry.lspServers;
		if (!lspServers) return;

		const targetPath = path.join(cachePath, ".lsp.json");
		if (typeof lspServers === "string") {
			const sourcePath = path.resolve(cachePath, lspServers);
			if (!pathIsWithin(cachePath, sourcePath)) {
				throw new Error(`Plugin "${entry.name}" lspServers path escapes the plugin directory`);
			}
			const content = await Bun.file(sourcePath).text();
			await Bun.write(targetPath, content);
			return;
		}

		await Bun.write(targetPath, `${JSON.stringify({ servers: lspServers }, null, 2)}\n`);
	}

	async #writeEmbeddedDapConfig(entry: MarketplacePluginEntry, cachePath: string): Promise<void> {
		const dapAdapters = entry.dapAdapters;
		if (!dapAdapters) return;

		if (typeof dapAdapters === "string") {
			const sourcePath = path.resolve(cachePath, dapAdapters);
			if (!pathIsWithin(cachePath, sourcePath)) {
				throw new Error(`Plugin "${entry.name}" dapAdapters path escapes the plugin directory`);
			}
			const extension = path.extname(sourcePath).toLowerCase();
			const targetFilename = extension === ".yaml" || extension === ".yml" ? `.dap${extension}` : ".dap.json";
			const targetPath = path.join(cachePath, targetFilename);
			const content = await Bun.file(sourcePath).text();
			await Bun.write(targetPath, content);
			return;
		}

		const targetPath = path.join(cachePath, ".dap.json");
		await Bun.write(targetPath, `${JSON.stringify({ adapters: dapAdapters }, null, 2)}\n`);
	}

	/**
	 * Resolve the version a catalog entry publishes, so install and {@link checkForUpdates}
	 * agree. Relative sources (files in the marketplace clone) use Claude Code's precedence:
	 * 1. Plugin manifest (`.claude-plugin/plugin.json`, then Agent Plugins root `plugin.json`)
	 * 2. Catalog entry `version`
	 * 3. `package.json` version
	 * 4. Pinned git SHA from the source definition (truncated to 7 chars)
	 *
	 * Remote sources are readable only after cloning, so an update check sees the catalog
	 * entry alone (`pluginDir` undefined): installs put the entry's version first and checks
	 * resolve nothing else, or a manifest/SHA mismatch would report an update forever.
	 * `undefined` when nothing declares a version.
	 */
	async #resolveCatalogVersion(
		entry: MarketplacePluginEntry,
		pluginDir: string | undefined,
	): Promise<string | undefined> {
		if (typeof entry.source !== "string" && entry.version) return entry.version;
		if (!pluginDir) return undefined;
		const readVersion = async (file: string): Promise<string | undefined> => {
			try {
				const content = await Bun.file(path.join(pluginDir, file)).json();
				return typeof content?.version === "string" && content.version ? content.version : undefined;
			} catch {
				// Missing or invalid — try next source
				return undefined;
			}
		};

		const manifestVersion =
			(await readVersion(path.join(".claude-plugin", "plugin.json"))) ?? (await readVersion("plugin.json"));
		if (manifestVersion) return manifestVersion;
		if (entry.version) return entry.version;
		const packageVersion = await readVersion("package.json");
		if (packageVersion) return packageVersion;
		if (typeof entry.source === "object" && "sha" in entry.source && entry.source.sha) {
			return entry.source.sha.slice(0, 7);
		}
		return undefined;
	}

	/** Validates and removes a marketplace plugin, or only validates when `dryRun` is set. */
	async uninstallPlugin(pluginId: string, scope?: "user" | "project", options?: { dryRun?: boolean }): Promise<void> {
		const parsed = parsePluginId(pluginId);
		if (!parsed) {
			throw new Error(`Invalid plugin ID format: "${pluginId}". Expected "name@marketplace".`);
		}

		const {
			scope: targetScope,
			entries: targetEntries,
			registry: targetReg,
		} = await this.#resolveInstalledScope(pluginId, scope, "remove");
		const registryPath = this.#registryPath(targetScope);
		const packageNames = await this.#resolveInstalledPackageNames(targetEntries, parsed.name);

		if (options?.dryRun) {
			return;
		}

		const lockPath = this.#runtimeLockPath(targetScope);
		const { plugins: configured } = await readRuntimeConfigForPublication(lockPath);
		const runtimeRoot = this.#runtimeRoot(targetScope);
		const dependencies = await this.#readRuntimeDependencyNames(targetScope);
		const retired = new Set(targetEntries.map(entry => path.resolve(entry.installPath)));
		const cachePrefix = path.resolve(
			getCachedPluginPrefix(this.#opts.pluginsCacheDir, parsed.marketplace, parsed.name),
		);
		const links = new Map<string, string>();
		for (const name of new Set([...packageNames, ...Object.keys(configured)])) {
			if (
				!RUNTIME_PACKAGE_NAME_RE.test(name) ||
				name.length > MAX_RUNTIME_PACKAGE_NAME_LENGTH ||
				dependencies.has(name)
			) {
				continue;
			}
			const link = runtimePackagePath(runtimeRoot, name);
			const target = await readRuntimeLinkTarget(link, await lstatIfExists(link));
			if (target !== undefined) {
				if (!(await runtimeTargetIsOwned(target, retired, cachePrefix))) continue;
				retired.add(target);
			} else if (!packageNames.has(name)) {
				continue;
			}
			links.set(name, link);
		}

		const updatedReg = removeInstalledPlugin(targetReg, pluginId);
		await writeInstalledPluginsRegistry(registryPath, updatedReg);

		for (const link of links.values()) {
			await fs.rm(link, { recursive: true, force: true });
		}
		if (links.size > 0) {
			const config = await readRuntimeConfigForPublication(lockPath);
			for (const name of links.keys()) {
				delete config.plugins[name];
				delete config.settings[name];
			}
			await this.#writeRuntimeConfig(targetScope, config);
		}
		await this.#addCopiesOfRetiredVersions(cachePrefix, parsed.marketplace, parsed.name, retired);
		await this.#removeUnreferencedCachePaths(retired);

		this.#clearCache();

		logger.debug("Plugin uninstalled", { pluginId, scope: targetScope });
	}

	// ── Plugin state ──────────────────────────────────────────────────────────

	async listInstalledPlugins(): Promise<InstalledPluginSummary[]> {
		const userReg = await readInstalledPluginsRegistry(this.#opts.installedRegistryPath);
		const projectReg = this.#opts.projectInstalledRegistryPath
			? await readInstalledPluginsRegistry(this.#opts.projectInstalledRegistryPath)
			: null;

		// Only enabled project installs shadow user installs — a disabled project copy leaves
		// the user entry as the active one and must not be reported as shadowed.
		const activeProjectIds = new Set(
			projectReg
				? Object.entries(projectReg.plugins)
						.filter(([, entries]) => entries.length > 0 && entries[0].enabled !== false)
						.map(([id]) => id)
				: [],
		);
		const results: InstalledPluginSummary[] = [];

		// Project entries first
		if (projectReg) {
			for (const [id, entries] of Object.entries(projectReg.plugins)) {
				results.push({ id, scope: "project", entries });
			}
		}
		// User entries (shadow-marked if overridden by project)
		for (const [id, entries] of Object.entries(userReg.plugins)) {
			results.push({
				id,
				scope: "user",
				entries,
				...(activeProjectIds.has(id) ? { shadowedBy: "project" as const } : {}),
			});
		}
		return results;
	}

	async setPluginEnabled(pluginId: string, enabled: boolean, scope?: "user" | "project"): Promise<void> {
		const {
			scope: targetScope,
			entries,
			registry: reg,
		} = await this.#resolveInstalledScope(pluginId, scope, "modify");
		const registryPath = this.#registryPath(targetScope);

		const updated = {
			...reg,
			plugins: {
				...reg.plugins,
				[pluginId]: entries.map(e => ({ ...e, enabled })),
			},
		};
		await writeInstalledPluginsRegistry(registryPath, updated);

		const fallbackName = parsePluginId(pluginId)?.name ?? pluginId;
		const packageNames = await this.#resolveInstalledPackageNames(entries, fallbackName);
		for (const packageName of packageNames) {
			await this.#setRuntimePluginEnabled(targetScope, packageName, enabled);
		}

		this.#clearCache();

		logger.debug("Plugin enabled state changed", { pluginId, enabled, scope: targetScope });
	}

	// ── Update / upgrade ─────────────────────────────────────────────────────

	// Refresh marketplace catalogs that haven't been updated in more than 24 h.
	// Per-marketplace failures are silently swallowed — offline is fine.
	async refreshStaleMarketplaces(): Promise<void> {
		await pruneAbandonedMarketplaceClones(this.#opts.marketplacesCacheDir);
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		const staleMs = 24 * 60 * 60 * 1000;
		for (const entry of reg.marketplaces) {
			if (Date.now() - Date.parse(entry.updatedAt) >= staleMs) {
				try {
					await this.updateMarketplace(entry.name);
				} catch {
					// Network or parse failure — leave stale, try next time.
				}
			}
		}
	}

	// Compare installed plugin versions against the version each catalog entry currently publishes
	// (see #resolveCatalogVersion). Returns one entry per (pluginId, scope) pair that is outdated.
	// Plugins whose catalog side declares no version are skipped: the "0.0.0" a reinstall records
	// for them is a fallback, not a newer version, and an unattended upgrade must not replace a
	// tagged install with it. The named force-reinstall preview still shows that fallback.
	async checkForUpdates(): Promise<Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }>> {
		const updates: Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }> = [];
		for (const row of await this.listCatalogVersions()) {
			const { to } = row;
			if (to && row.declared && classifyVersionChange(row.from, to) === "upgrade") {
				updates.push({ pluginId: row.pluginId, scope: row.scope, from: row.from, to });
			}
		}
		return updates;
	}

	// Every installed (pluginId, scope) pair whose marketplace catalog still lists the plugin, with the
	// installed version and the version a reinstall would record now. A local source that declares no
	// version gets `installPlugin`'s "0.0.0" fallback, and `declared` is false for that row; `to` is
	// undefined only for a remote source with no catalog version (known only after cloning). Same,
	// older and newer versions all appear; reads only the registries, cached catalogs and local
	// manifests.
	async listCatalogVersions(): Promise<
		Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string | undefined; declared: boolean }>
	> {
		const mktReg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		const rows: Array<{
			pluginId: string;
			scope: "user" | "project";
			from: string;
			to: string | undefined;
			declared: boolean;
		}> = [];

		// Keyed by (path, scope) so each scope is checked independently.
		// A plugin current in user scope but stale in project scope must still appear.
		const registryEntries: Array<[string, "user" | "project"]> = [[this.#opts.installedRegistryPath, "user"]];
		if (this.#opts.projectInstalledRegistryPath) {
			registryEntries.push([this.#opts.projectInstalledRegistryPath, "project"]);
		}

		for (const [regPath, scope] of registryEntries) {
			const instReg = await readInstalledPluginsRegistry(regPath);
			for (const [pluginId, entries] of Object.entries(instReg.plugins)) {
				const parsed = parsePluginId(pluginId);
				if (!parsed) continue;
				const installed = entries[0];
				if (!installed) continue;

				const mktEntry = mktReg.marketplaces.find(m => m.name === parsed.marketplace);
				if (!mktEntry) continue;

				let catalogVersion: string | undefined;
				let declared = false;
				try {
					const catalog = await this.#readCatalog(mktEntry);
					const pluginEntry = catalog.plugins.find(p => p.name === parsed.name);
					if (!pluginEntry) continue;
					// Relative sources resolve into the marketplace clone, whose manifests
					// `updateMarketplace` refreshes; remote sources yield no local dir.
					const pluginDir = await validatePluginSource(pluginEntry, {
						marketplaceClonePath: this.#resolveMarketplaceRoot(mktEntry),
						catalogMetadata: catalog.metadata,
					});
					const resolved = await this.#resolveCatalogVersion(pluginEntry, pluginDir);
					declared = resolved !== undefined;
					catalogVersion = resolved ?? (pluginDir ? "0.0.0" : undefined);
				} catch {
					continue;
				}

				rows.push({ pluginId, scope, from: installed.version, to: catalogVersion, declared });
			}
		}

		return rows;
	}

	// Re-install a specific plugin at the latest catalog version (force-overwrites).
	async upgradePlugin(pluginId: string, scope?: "user" | "project"): Promise<InstalledPluginEntry> {
		const { name, marketplace, scopes } = await this.#resolveUpgradeScopes(pluginId, scope, { across: false });
		return this.installPlugin(name, marketplace, { force: true, scope: scopes[0] });
	}

	// Upgrade a plugin across all scopes where it is installed.
	// Returns one entry per scope upgraded (0–2 entries).
	async upgradePluginAcrossScopes(pluginId: string): Promise<InstalledPluginEntry[]> {
		const { name, marketplace, scopes } = await this.#resolveUpgradeScopes(pluginId, undefined, { across: true });
		for (const target of scopes) {
			await this.installPlugin(name, marketplace, { force: true, scope: target });
		}
		// A later scope's reinstall can also replace an earlier scope's same-version copy.
		const { projectEntries, userEntries } = await this.#findInBothRegistries(pluginId);
		return scopes.map(scope => {
			const entry = (scope === "project" ? projectEntries : userEntries)?.[0];
			if (!entry) throw new Error(`Plugin "${pluginId}" is not installed in ${scope} scope`);
			return entry;
		});
	}

	// What `upgradePlugin(pluginId, scope)` (scope given) or `upgradePluginAcrossScopes(pluginId)`
	// (no scope) would reinstall, one row per scope in the same order, without changing anything.
	// Throws the errors the real upgrade would throw before it writes. `to` is undefined only when a
	// remote source declares no catalog version (known only after fetching the source).
	async previewUpgradePlugin(
		pluginId: string,
		scope?: "user" | "project",
	): Promise<
		Array<{ scope: "user" | "project"; from: string | undefined; to: string | undefined; change?: VersionChange }>
	> {
		const { name, marketplace, scopes } = await this.#resolveUpgradeScopes(pluginId, scope, { across: !scope });
		const versions = await this.listCatalogVersions();
		const rows: Array<{
			scope: "user" | "project";
			from: string | undefined;
			to: string | undefined;
			change?: VersionChange;
		}> = [];
		for (const target of scopes) {
			await this.validateInstallPlugin(name, marketplace, { force: true, scope: target });
			const row = versions.find(v => v.pluginId === pluginId && v.scope === target);
			const change = row?.to ? classifyVersionChange(row.from, row.to) : undefined;
			rows.push({ scope: target, from: row?.from, to: row?.to, change });
		}
		return rows;
	}

	// The scopes an upgrade of `pluginId` reinstalls. `across`: every installed scope, project first.
	// Otherwise exactly one: `scope` if given, else the only installed scope.
	async #resolveUpgradeScopes(
		pluginId: string,
		scope: "user" | "project" | undefined,
		opts: { across: boolean },
	): Promise<{ name: string; marketplace: string; scopes: Array<"user" | "project"> }> {
		const parsed = parsePluginId(pluginId);
		if (!parsed) {
			throw new Error(`Invalid plugin ID: "${pluginId}". Expected "name@marketplace".`);
		}

		const { userEntries, projectEntries } = await this.#findInBothRegistries(pluginId);

		const inUser = userEntries && userEntries.length > 0;
		const inProject = projectEntries && projectEntries.length > 0;

		if (!inUser && !inProject) {
			throw new Error(`Plugin "${pluginId}" is not installed`);
		}

		let scopes: Array<"user" | "project">;
		if (opts.across) {
			scopes = [];
			if (inProject) scopes.push("project");
			if (inUser) scopes.push("user");
		} else if (inUser && inProject) {
			if (!scope) {
				throw new Error(
					`Plugin "${pluginId}" is installed in both user and project scope. Use --scope user or --scope project to specify which to upgrade.`,
				);
			}
			scopes = [scope];
		} else if (inProject) {
			if (scope === "user") throw new Error(`Plugin "${pluginId}" is not installed in user scope`);
			scopes = ["project"];
		} else {
			if (scope === "project") throw new Error(`Plugin "${pluginId}" is not installed in project scope`);
			scopes = ["user"];
		}

		return { name: parsed.name, marketplace: parsed.marketplace, scopes };
	}

	// Upgrade every (pluginId, scope) pair that checkForUpdates reports as outdated.
	// Only stale scopes are touched; a current user install is not re-installed when only
	// the project scope is stale. Per-entry failures are skipped — partial success is returned.
	async upgradeAllPlugins(): Promise<
		Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }>
	> {
		const updates = await this.checkForUpdates();
		const results: Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }> = [];
		for (const update of updates) {
			try {
				const entry = await this.upgradePlugin(update.pluginId, update.scope);
				results.push({ pluginId: update.pluginId, scope: update.scope, from: update.from, to: entry.version });
			} catch {
				// Skip this entry; partial upgrades are better than none.
			}
		}
		return results;
	}

	// What `upgradeAllPlugins()` would reinstall, without changing anything. A row whose install the
	// current state already refuses (a runtime package name another plugin owns, a version unsafe as
	// a cache path) is left out, because the real run skips it too.
	async previewUpgradeAllPlugins(): Promise<
		Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }>
	> {
		const rows: Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }> = [];
		for (const update of await this.checkForUpdates()) {
			const parsed = parsePluginId(update.pluginId);
			if (!parsed) continue;
			try {
				await this.validateInstallPlugin(parsed.name, parsed.marketplace, { force: true, scope: update.scope });
			} catch {
				continue;
			}
			rows.push(update);
		}
		return rows;
	}

	// ── Private helpers ───────────────────────────────────────────────────────

	#runtimeRoot(scope: "user" | "project"): string {
		return path.dirname(this.#registryPath(scope));
	}

	#runtimeLockPath(scope: "user" | "project"): string {
		return path.join(this.#runtimeRoot(scope), "omp-plugins.lock.json");
	}

	async #loadRuntimeConfig(scope: "user" | "project"): Promise<PluginRuntimeConfig> {
		try {
			return normalizePluginRuntimeConfig(await Bun.file(this.#runtimeLockPath(scope)).json());
		} catch (err) {
			if (isEnoent(err)) return normalizePluginRuntimeConfig({});
			logger.warn("Failed to load marketplace plugin runtime config", {
				path: this.#runtimeLockPath(scope),
				error: String(err),
			});
			return normalizePluginRuntimeConfig({});
		}
	}

	async #writeRuntimeConfig(scope: "user" | "project", config: PluginRuntimeConfig): Promise<void> {
		await writePluginRuntimeConfig(this.#runtimeLockPath(scope), config);
	}

	async #resolvePluginPackageName(installPath: string, fallbackName: string): Promise<string> {
		try {
			const pkg: { name?: unknown } = await Bun.file(path.join(installPath, "package.json")).json();
			const name = typeof pkg.name === "string" && pkg.name.length > 0 ? pkg.name : fallbackName;
			return assertRuntimePackageName(name);
		} catch (err) {
			if (isEnoent(err)) return assertRuntimePackageName(fallbackName);
			throw err;
		}
	}

	/** Physical generations must not hide a collision between logical cache keys. */
	#assertCachePathAvailable(
		cachePath: string,
		pluginId: string,
		registries: readonly InstalledPluginsRegistry[],
	): void {
		const key = path.resolve(cachePath).toLowerCase();
		for (const registry of registries) {
			for (const installedPluginId in registry.plugins) {
				if (installedPluginId === pluginId) continue;
				for (const entry of registry.plugins[installedPluginId]) {
					if (getLogicalCachePath(entry.installPath).toLowerCase() === key) {
						throw new Error(
							`Plugin cache path for "${pluginId}" case-collides with installed plugin "${installedPluginId}" ` +
								`on case-insensitive filesystems. Uninstall "${installedPluginId}" first.`,
						);
					}
				}
			}
		}
	}
	async #prepareRuntimePublication(
		scope: PluginScope,
		packageName: string,
		registry: InstalledPluginsRegistry,
		pluginId: string,
		fallbackName: string,
		cachePrefix: string,
		entries: readonly InstalledPluginEntry[],
	): Promise<RuntimePublication> {
		const key = packageName.toLowerCase();

		// Marketplace plugins recorded in this scope's installed registry (keyed by plugin id).
		for (const installedPluginId in registry.plugins) {
			if (installedPluginId === pluginId) continue;
			const fallbackName = parsePluginId(installedPluginId)?.name ?? installedPluginId;
			const installedNames = await this.#resolveInstalledPackageNames(
				registry.plugins[installedPluginId],
				fallbackName,
			);
			for (const installedName of installedNames) {
				if (installedName.toLowerCase() === key) {
					throw new Error(
						`Runtime package name "${packageName}" conflicts with installed plugin "${installedPluginId}"`,
					);
				}
			}
		}

		const dependencies = await this.#readRuntimeDependencyNames(scope);
		for (const dep of dependencies) {
			if (dep.toLowerCase() === key) {
				throw new Error(`Runtime package name "${packageName}" conflicts with installed package "${dep}"`);
			}
		}

		const config = await readRuntimeConfigForPublication(this.#runtimeLockPath(scope));
		const previousNames = await this.#resolveInstalledPackageNames(entries, fallbackName);
		const previousPaths = new Set(entries.map(entry => path.resolve(entry.installPath)));
		const ownedTargets = new Set<string>();
		const oldNames: string[] = [];
		const runtimeRoot = this.#runtimeRoot(scope);
		const linkPath = runtimePackagePath(runtimeRoot, packageName);
		const linkStat = await lstatIfExists(linkPath);
		for (const name of new Set([...previousNames, ...Object.keys(config.plugins), packageName])) {
			if (!RUNTIME_PACKAGE_NAME_RE.test(name) || name.length > MAX_RUNTIME_PACKAGE_NAME_LENGTH) continue;
			const runtimePath = runtimePackagePath(runtimeRoot, name);
			const stat = name === packageName ? linkStat : await lstatIfExists(runtimePath);
			const target = await readRuntimeLinkTarget(runtimePath, stat);
			let owned = previousNames.has(name);
			if (target !== undefined) {
				owned = await runtimeTargetIsOwned(target, previousPaths, cachePrefix);
				if (owned) ownedTargets.add(target);
			}
			if (!owned && name.toLowerCase() === key && (target !== undefined || Object.hasOwn(config.plugins, name))) {
				throw new Error(`Runtime package name "${packageName}" conflicts with installed package "${name}"`);
			}
			if (owned && name !== packageName && !dependencies.has(name)) oldNames.push(name);
		}
		return {
			linkPath,
			replaceDirectory: linkStat !== undefined && !linkStat.isSymbolicLink(),
			oldNames,
			retiredTargets: ownedTargets,
		};
	}

	async #readRuntimeDependencyNames(scope: "user" | "project"): Promise<Set<string>> {
		const names = new Set<string>();
		try {
			const pkg: { dependencies?: Record<string, unknown> } = await Bun.file(
				path.join(this.#runtimeRoot(scope), "package.json"),
			).json();
			if (pkg.dependencies && typeof pkg.dependencies === "object") {
				for (const dep in pkg.dependencies) names.add(dep);
			}
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		return names;
	}

	async #resolveInstalledPackageNames(
		entries: readonly InstalledPluginEntry[],
		fallbackName: string,
	): Promise<Set<string>> {
		const packageNames = new Set<string>();
		for (const entry of entries) {
			packageNames.add(await this.#resolvePluginPackageName(entry.installPath, fallbackName));
		}
		return packageNames;
	}

	async #publishRuntimeLink(runtime: RuntimePublication, cachePath: string): Promise<void> {
		await fs.mkdir(path.dirname(runtime.linkPath), { recursive: true });
		await publishPluginDirectoryLink(cachePath, runtime.linkPath, runtime.replaceDirectory);
	}

	async #publishRuntimePlugin(
		scope: PluginScope,
		runtime: RuntimePublication,
		packageName: string,
		cachePath: string,
		version: string,
		enabled: boolean | undefined,
	): Promise<void> {
		await this.#publishRuntimeLink(runtime, cachePath);

		const config = await readRuntimeConfigForPublication(this.#runtimeLockPath(scope));
		const { oldNames } = runtime;
		const previous = config.plugins[packageName];
		const oldName = oldNames[0];
		const carry = oldName === undefined ? undefined : config.plugins[oldName];
		config.plugins[packageName] = {
			version,
			enabledFeatures: previous?.enabledFeatures ?? carry?.enabledFeatures ?? null,
			enabled: enabled ?? previous?.enabled ?? carry?.enabled ?? true,
		};
		if (
			oldName !== undefined &&
			config.settings[packageName] === undefined &&
			config.settings[oldName] !== undefined
		) {
			config.settings[packageName] = config.settings[oldName];
		}
		await this.#writeRuntimeConfig(scope, config);
	}

	async #dropPreviousRuntimeNames(scope: PluginScope, runtime: RuntimePublication): Promise<void> {
		if (runtime.oldNames.length === 0) return;
		const config = await readRuntimeConfigForPublication(this.#runtimeLockPath(scope));
		for (const name of runtime.oldNames) {
			delete config.plugins[name];
			delete config.settings[name];
		}
		await this.#writeRuntimeConfig(scope, config);
		const live = await lstatIfExists(runtime.linkPath);
		for (const name of runtime.oldNames) {
			const stalePath = runtimePackagePath(this.#runtimeRoot(scope), name);
			const stale = await lstatIfExists(stalePath);
			// Different spellings can resolve to the very same link on a case-insensitive filesystem.
			if (stale && !sameFile(stale, live)) {
				await fs.rm(stalePath, { recursive: true, force: true });
			}
		}
	}

	async #setRuntimePluginEnabled(scope: "user" | "project", packageName: string, enabled: boolean): Promise<void> {
		const config = await this.#loadRuntimeConfig(scope);
		const previous = config.plugins[packageName];
		if (!previous) return;

		config.plugins[packageName] = { ...previous, enabled };
		await this.#writeRuntimeConfig(scope, config);
	}

	#registryPath(scope: "user" | "project"): string {
		if (scope === "project") {
			if (!this.#opts.projectInstalledRegistryPath) {
				throw new Error("project-scoped install requires running inside a project directory");
			}
			return this.#opts.projectInstalledRegistryPath;
		}
		return this.#opts.installedRegistryPath;
	}

	/** Records the cwd project registry in the user-level index so cache cleanup run elsewhere sees its installs. */
	async #trackProjectRegistry(): Promise<void> {
		const indexPath = getProjectRegistriesIndexPath(this.#opts.installedRegistryPath);
		const registryPath = path.resolve(this.#registryPath("project"));
		const indexed = await readProjectRegistryPaths(indexPath);
		if (!indexed.includes(registryPath)) {
			await writeProjectRegistriesIndex(indexPath, [...indexed, registryPath]);
		}
	}

	/**
	 * Add every published copy of each version a retired path names. Installs keep earlier copies of the
	 * version they publish, for running sessions; once a scope drops that version, its other copies go
	 * the same way as the one the scope named, so they cannot outlive every install.
	 */
	async #addCopiesOfRetiredVersions(
		cachePrefix: string,
		marketplace: string,
		name: string,
		retired: Set<string>,
	): Promise<void> {
		const versions = new Set<string>();
		for (const target of retired) {
			const version = getPublishedCacheVersion(cachePrefix, target);
			if (version !== undefined) versions.add(version);
		}
		if (versions.size === 0) return;
		let copies: string[];
		try {
			copies = await listPublishedCachePaths(this.#opts.pluginsCacheDir, marketplace, name);
		} catch (err) {
			// The registry and links are already saved; an unreadable cache only keeps the earlier copies.
			logger.warn("Could not list plugin cache copies; keeping earlier copies", { error: String(err) });
			return;
		}
		for (const copy of copies) {
			const version = getPublishedCacheVersion(cachePrefix, copy);
			if (version !== undefined && versions.has(version)) retired.add(copy);
		}
	}

	/** Remove only retired copies no installed registry or runtime lock link still points to. */
	async #removeUnreferencedCachePaths(
		candidates: ReadonlySet<string>,
		retainedPaths?: ReadonlySet<string>,
	): Promise<void> {
		if (candidates.size === 0) return;
		const removable: string[] = [];
		try {
			const userRegistry = path.resolve(this.#opts.installedRegistryPath);
			const indexPath = getProjectRegistriesIndexPath(userRegistry);
			const indexed = await readProjectRegistryPaths(indexPath);
			const projects = new Set(indexed);
			if (this.#opts.projectInstalledRegistryPath) {
				projects.add(path.resolve(this.#opts.projectInstalledRegistryPath));
			}
			projects.delete(userRegistry);
			const paths = new Set(retainedPaths);
			const live: string[] = [];
			await collectInstalledCacheReferences(userRegistry, paths);
			for (const project of projects) {
				if (await collectInstalledCacheReferences(project, paths)) live.push(project);
			}

			// Compare actual files, not spellings. A case variant of a legacy path can be
			// the same directory; a replacement with an @ suffix is a different directory.
			const referenced = new Set<string>();
			for (const file of paths) {
				const id = await directoryIdentity(file);
				if (id !== undefined) referenced.add(id);
			}
			const cacheRoot = await directoryIdentity(this.#opts.pluginsCacheDir);
			if (cacheRoot !== undefined) {
				for (const candidate of candidates) {
					// This process's own user registry does not list the developer's installs, so no check here sees their use.
					if (isDeveloperPluginStateInTestRunner(candidate)) continue;
					const stat = await lstatIfExists(candidate);
					if (!stat?.isDirectory() || referenced.has(`${stat.dev}:${stat.ino}`)) continue;
					if ((await directoryIdentity(path.dirname(candidate))) === cacheRoot) removable.push(candidate);
				}
			}
			if (live.length !== indexed.length || live.some((p, i) => p !== indexed[i])) {
				await writeProjectRegistriesIndex(indexPath, live);
			}
		} catch (err) {
			// A malformed or unreadable index, registry, lock or link cannot prove a copy unused.
			logger.warn("Could not verify plugin cache references; keeping retired copies", { error: String(err) });
			return;
		}
		for (const candidate of removable) {
			try {
				await fs.rm(candidate, { recursive: true, force: true });
			} catch (err) {
				logger.warn("Could not remove a retired plugin cache copy", { path: candidate, error: String(err) });
			}
		}
	}

	/**
	 * The scope an operation on installed `pluginId` targets, with that scope's entries and registry:
	 * `scope` must be given when the plugin is installed in both, and must hold the plugin when given.
	 */
	async #resolveInstalledScope(
		pluginId: string,
		scope: "user" | "project" | undefined,
		action: "remove" | "modify",
	): Promise<{
		scope: "user" | "project";
		entries: InstalledPluginEntry[];
		registry: InstalledPluginsRegistry;
	}> {
		const { userEntries, projectEntries, userReg, projectReg } = await this.#findInBothRegistries(pluginId);
		const inUser = userEntries && userEntries.length > 0;
		const inProject = projectEntries && projectEntries.length > 0;

		if (!inUser && !inProject) {
			throw new Error(`Plugin "${pluginId}" is not installed`);
		}

		// Disambiguation: if installed in both scopes and no explicit scope, require one.
		let targetScope: "user" | "project";
		if (inUser && inProject) {
			if (!scope) {
				throw new Error(
					`Plugin "${pluginId}" is installed in both user and project scope. Use --scope user or --scope project to specify which to ${action}.`,
				);
			}
			targetScope = scope;
		} else if (inProject) {
			if (scope === "user") {
				throw new Error(`Plugin "${pluginId}" is not installed in user scope`);
			}
			targetScope = "project";
		} else {
			if (scope === "project") {
				throw new Error(`Plugin "${pluginId}" is not installed in project scope`);
			}
			targetScope = "user";
		}

		return targetScope === "project"
			? { scope: targetScope, entries: projectEntries!, registry: projectReg }
			: { scope: targetScope, entries: userEntries!, registry: userReg };
	}

	async #findInBothRegistries(pluginId: string): Promise<{
		userEntries: InstalledPluginEntry[] | undefined;
		projectEntries: InstalledPluginEntry[] | undefined;
		userReg: InstalledPluginsRegistry;
		projectReg: InstalledPluginsRegistry;
	}> {
		const [userReg, projectReg] = await Promise.all([
			readInstalledPluginsRegistry(this.#opts.installedRegistryPath),
			this.#opts.projectInstalledRegistryPath
				? readInstalledPluginsRegistry(this.#opts.projectInstalledRegistryPath)
				: Promise.resolve({ version: 2 as const, plugins: {} as Record<string, InstalledPluginEntry[]> }),
		]);
		return {
			userEntries: getInstalledPlugin(userReg, pluginId),
			projectEntries: getInstalledPlugin(projectReg, pluginId),
			userReg,
			projectReg,
		};
	}

	async #readCatalog(entry: MarketplaceRegistryEntry): Promise<MarketplaceCatalog> {
		const catalogPath = path.resolve(expandTilde(entry.catalogPath));
		try {
			const content = await Bun.file(catalogPath).text();
			return parseMarketplaceCatalog(content, catalogPath);
		} catch (err) {
			if (isEnoent(err)) {
				throw new Error(`Marketplace catalog not found at ${catalogPath}. Try: /marketplace update ${entry.name}`);
			}
			throw err;
		}
	}

	/**
	 * Compute the marketplace root directory for source resolution.
	 *
	 * For local sources: sourceUri IS the local path, so resolve it directly.
	 * This gives the directory containing `.claude-plugin/marketplace.json`,
	 * which is what resolvePluginSource expects as `marketplaceClonePath`.
	 *
	 * For remote sources (git/github/url): the catalog was cloned into
	 * `<marketplacesCacheDir>/<name>/`, so the root is the parent of catalogPath.
	 */
	#resolveMarketplaceRoot(entry: MarketplaceRegistryEntry): string {
		if (entry.sourceType === "local") {
			return path.resolve(expandTilde(entry.sourceUri));
		}
		// For git/github/url sources, the catalog lives at <cloneDir>/marketplace.json
		// under marketplacesCacheDir/<name>/; parent = <marketplacesCacheDir>/<name>/
		return path.dirname(path.resolve(expandTilde(entry.catalogPath)));
	}
}
