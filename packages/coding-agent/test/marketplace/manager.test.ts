import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { listOmpExtensionRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { getEnabledPlugins } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import {
	cachePlugin,
	type InstalledPluginEntry,
	MarketplaceManager,
	type MarketplaceManagerOptions,
	readInstalledPluginsRegistry,
	readMarketplacesRegistry,
	writeMarketplacesRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { writePluginRuntimeConfig } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/runtime-config";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

type Json = Record<string, unknown>;
type Scope = "user" | "project";

const HELLO = "hello-plugin@test-marketplace";
const UPDATE: Array<{ pluginId: string; scope: Scope; from: string; to: string }> = [
	{ pluginId: HELLO, scope: "user", from: "1.0.0", to: "2.0.0" },
];

/** Writes `content` (JSON-encoded unless a string) to `file`, creating parent dirs. */
function put(file: string, content: string | Json): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

async function editJson(file: string, edit: (json: Json) => void): Promise<void> {
	const json = await Bun.file(file).json();
	edit(json);
	put(file, json);
}

/** Sets `json[key]`, deleting it when `value` is undefined. */
function setField(json: Json, key: string, value: unknown): void {
	if (value === undefined) delete json[key];
	else json[key] = value;
}

/** Case-exact directory lookup (existsSync is case-insensitive on macOS). */
function hasExactEntry(dirPath: string, entry: string): boolean {
	return fs.readdirSync(dirPath).includes(entry);
}

/** Marketplace at `root`; entries default to `./plugins/<name>` at 1.0.0, `files` are relative to `root`. */
function writeMarketplace(
	root: string,
	name: string,
	plugins: Array<{ name: string } & Json>,
	files: Record<string, string | Json> = {},
): string {
	put(path.join(root, ".claude-plugin", "marketplace.json"), {
		name,
		owner: { name: "Test Author" },
		plugins: plugins.map(plugin => ({ source: `./plugins/${plugin.name}`, version: "1.0.0", ...plugin })),
	});
	for (const plugin of plugins) fs.mkdirSync(path.join(root, "plugins", plugin.name), { recursive: true });
	for (const file in files) put(path.join(root, file), files[file]);
	return root;
}

/** Single-plugin marketplace whose package.json declares `runtimeName`. */
function namedMarketplace(root: string, marketplace: string, plugin: string, runtimeName = plugin): string {
	return writeMarketplace(root, marketplace, [{ name: plugin }], {
		[`plugins/${plugin}/package.json`]: { name: runtimeName, version: "1.0.0" },
	});
}

/** User-level paths under `root`; omitting `projectRegistry` mimics running omp outside the project. */
function managerOptions(root: string, projectRegistry?: string): MarketplaceManagerOptions {
	return {
		marketplacesRegistryPath: path.join(root, "marketplaces.json"),
		installedRegistryPath: path.join(root, "installed_plugins.json"),
		projectInstalledRegistryPath: projectRegistry,
		marketplacesCacheDir: path.join(root, "cache", "marketplaces"),
		pluginsCacheDir: path.join(root, "cache", "plugins"),
	};
}

function createManager(root: string, projectRegistry?: string): MarketplaceManager {
	return new MarketplaceManager(managerOptions(root, projectRegistry));
}

function pluginManagerAt(root: string): PluginManager {
	spyOn(piUtils, "getPluginsDir").mockReturnValue(root);
	spyOn(piUtils, "getPluginsNodeModules").mockReturnValue(path.join(root, "node_modules"));
	spyOn(piUtils, "getPluginsPackageJson").mockReturnValue(path.join(root, "package.json"));
	spyOn(piUtils, "getPluginsLockfile").mockReturnValue(path.join(root, "omp-plugins.lock.json"));
	spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(path.join(root, "plugin-overrides.json"));
	return new PluginManager(root);
}

// Imports `local-dep` the way a plugin's own extension does: from the plugin's cached directory.
function importCachedDependency(cachePath: string): { exitCode: number | null; value: string } {
	const proc = Bun.spawnSync([process.execPath, "-e", "import { value } from 'local-dep'; console.log(value)"], {
		cwd: cachePath,
	});
	return { exitCode: proc.exitCode, value: proc.stdout.toString().trim() };
}

/** A marketplace plugin whose package.json depends on a local `file:` package, so no network is needed. */
function writePluginWithLocalDependency(root: string): { source: string; dependency: string } {
	writeMarketplace(root, "deps-market", [{ name: "widget" }]);
	const source = path.join(root, "plugins", "widget");
	const dependency = path.join(source, "vendor", "local-dep");
	put(path.join(dependency, "package.json"), { name: "local-dep", version: "1.0.0" });
	put(path.join(dependency, "index.js"), "export const value = 42;\n");
	put(path.join(source, "package.json"), {
		name: "widget",
		version: "1.0.0",
		dependencies: { "local-dep": "file:./vendor/local-dep" },
	});
	return { source, dependency };
}

describe("MarketplaceManager", () => {
	let root: string;
	let manager: MarketplaceManager;
	/** Writable hello-plugin marketplace; plugin.json's version takes precedence over the catalog entry's. */
	let mkt: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-test-"));
		// Distinct project runtime root, mirroring production (~/.omp/plugins vs <project>/.omp/plugins).
		manager = createManager(root, path.join(root, "project", "installed_plugins.json"));
		mkt = writeMarketplace(path.join(root, "mkt"), "test-marketplace", [{ name: "hello-plugin" }], {
			"plugins/hello-plugin/.claude-plugin/plugin.json": { name: "hello-plugin", version: "1.0.0" },
			"plugins/hello-plugin/package.json": {
				name: "hello-plugin",
				version: "1.0.0",
				omp: { extensions: ["./extensions"] },
			},
			"plugins/hello-plugin/extensions/index.ts": "export default {};\n",
		});
	});

	afterEach(() => {
		mock.restore();
		removeSyncWithRetries(root);
	});

	const addHello = () => manager.addMarketplace(mkt);
	const installHello = (options?: { force?: boolean; scope?: Scope }) =>
		manager.installPlugin("hello-plugin", "test-marketplace", options);
	async function installHelloIn(...scopes: Scope[]): Promise<InstalledPluginEntry[]> {
		await addHello();
		const entries: InstalledPluginEntry[] = [];
		for (const scope of scopes) entries.push(await installHello({ scope }));
		return entries;
	}
	const lock = (dir = root) => Bun.file(path.join(dir, "omp-plugins.lock.json")).json();
	const lockKeys = async (dir = root) => Object.keys((await lock(dir)).plugins).sort();
	const installedIds = async () => (await manager.listInstalledPlugins()).map(plugin => plugin.id).sort();
	const linked = (name: string, dir = root) => hasExactEntry(path.join(dir, "node_modules"), name);
	const realLink = (name: string) => fs.realpathSync(path.join(root, "node_modules", name));
	const registered = async (scope: Scope) => {
		const file = scope === "user" ? "installed_plugins.json" : path.join("project", "installed_plugins.json");
		return (await readInstalledPluginsRegistry(path.join(root, file))).plugins[HELLO];
	};
	const catalogPath = async () => (await manager.listMarketplaces())[0].catalogPath;
	const setCatalogEntry = async (key: string, value: unknown) =>
		editJson(await catalogPath(), catalog => setField((catalog.plugins as Json[])[0], key, value));
	const helloFile = (...parts: string[]) => path.join(mkt, "plugins", "hello-plugin", ...parts);
	const setVersion = (file: string, version: string | undefined) =>
		editJson(file, json => setField(json, "version", version));
	const setPluginJsonVersion = (version: string | undefined) =>
		setVersion(helloFile(".claude-plugin", "plugin.json"), version);

	/** Links a non-marketplace package `name` into `runtimeDir`, recorded as an npm dependency or a lockfile entry. */
	function linkPackage(runtimeDir: string, name: string, version: string, registration: "dependency" | "lock") {
		const pkg = fs.mkdtempSync(path.join(root, "pkg-"));
		put(path.join(pkg, "package.json"), { name, version });
		const link = path.join(runtimeDir, "node_modules", name);
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(pkg, link, "dir");
		if (registration === "dependency")
			put(path.join(runtimeDir, "package.json"), { dependencies: { [name]: version } });
		else
			put(path.join(runtimeDir, "omp-plugins.lock.json"), {
				plugins: { [name]: { version, enabledFeatures: null, enabled: true } },
				settings: {},
			});
		return { pkg, link };
	}

	// ── Marketplaces ───────────────────────────────────────────────────────

	it("adds, lists, rejects duplicates of, and removes a marketplace", async () => {
		const entry = await addHello();
		expect((await manager.listMarketplaces()).map(m => m.name)).toEqual(["test-marketplace"]);
		await expect(addHello()).rejects.toThrow(/already exists/);
		expect(fs.existsSync(entry.catalogPath)).toBe(true);

		await manager.removeMarketplace("test-marketplace");
		expect(await manager.listMarketplaces()).toEqual([]);
		expect(fs.existsSync(path.dirname(entry.catalogPath))).toBe(false);
	});

	it("rejects a case-equivalent marketplace before replacing its cache", async () => {
		const existing = await addHello();
		const cachedCatalog = await Bun.file(existing.catalogPath).text();
		spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ name: "Test-Marketplace", owner: { name: "Test Author" }, plugins: [] })),
		);

		await expect(manager.addMarketplace("https://example.com/marketplace.json")).rejects.toThrow(
			'conflicts with existing marketplace "test-marketplace"',
		);
		expect(await Bun.file(existing.catalogPath).text()).toBe(cachedCatalog);
		expect(hasExactEntry(path.join(root, "cache", "marketplaces"), "Test-Marketplace")).toBe(false);
		expect(await manager.listMarketplaces()).toHaveLength(1);
	});

	it("updateMarketplace keeps addedAt, bumps updatedAt, and expands a home-relative catalog path", async () => {
		const fakeHome = path.join(root, "home");
		const cwd = path.join(root, "cwd");
		fs.mkdirSync(fakeHome);
		fs.mkdirSync(cwd);
		spyOn(os, "homedir").mockReturnValue(fakeHome);
		const added = await addHello();
		const catalog = "~/.omp/plugins/cache/marketplaces/test-marketplace/marketplace.json";
		const registryPath = path.join(root, "marketplaces.json");
		const registry = await readMarketplacesRegistry(registryPath);
		await writeMarketplacesRegistry(registryPath, {
			...registry,
			marketplaces: [{ ...added, catalogPath: catalog }],
		});

		const originalCwd = process.cwd();
		process.chdir(cwd);
		try {
			const updated = await manager.updateMarketplace("test-marketplace");
			expect(updated.addedAt).toBe(added.addedAt);
			expect(new Date(updated.updatedAt) >= new Date(added.addedAt)).toBe(true);
		} finally {
			process.chdir(originalCwd);
		}
		expect(fs.existsSync(path.join(fakeHome, catalog.slice(2)))).toBe(true);
		expect(fs.existsSync(path.join(cwd, catalog))).toBe(false);
	});

	it("listAvailablePlugins lists all catalogs or filters to one marketplace", async () => {
		await addHello();
		await manager.addMarketplace(namedMarketplace(path.join(root, "other"), "other-market", "other-plugin"));
		const names = async (marketplace?: string) =>
			(await manager.listAvailablePlugins(marketplace)).map(plugin => plugin.name).sort();
		expect(await names()).toEqual(["hello-plugin", "other-plugin"]);
		expect(await names("test-marketplace")).toEqual(["hello-plugin"]);
	});

	it.each<[string, (m: MarketplaceManager) => Promise<unknown>, RegExp]>([
		["updateMarketplace", m => m.updateMarketplace("ghost"), /not found/],
		["listAvailablePlugins", m => m.listAvailablePlugins("no-such"), /not found/],
		[
			"installPlugin (marketplace)",
			m => m.installPlugin("hello-plugin", "no-such-market"),
			/Marketplace "no-such-market" not found/,
		],
		[
			"installPlugin (plugin)",
			m => m.installPlugin("ghost-plugin", "test-marketplace"),
			/Plugin "ghost-plugin" not found in marketplace "test-marketplace"/,
		],
		["uninstallPlugin", m => m.uninstallPlugin("ghost-plugin@nowhere"), /not installed/],
		["setPluginEnabled", m => m.setPluginEnabled("ghost@nowhere", true), /not installed/],
		["uninstallPlugin (bad id)", m => m.uninstallPlugin("no-at-sign"), /Invalid plugin ID format/],
		["upgradePlugin (bad id)", m => m.upgradePlugin("no-at-sign"), /Invalid plugin ID/],
	])("%s rejects unknown targets", async (_name, run, error) => {
		await addHello();
		await expect(run(manager)).rejects.toThrow(error);
	});

	// ── Install ────────────────────────────────────────────────────────────

	it("install, enable toggling, and uninstall keep cache, link, lockfile, and registry in sync", async () => {
		await addHello();
		const entry = await installHello();
		expect(entry.scope).toBe("user");
		expect(realLink("hello-plugin")).toBe(fs.realpathSync(entry.installPath));
		expect((await lock()).plugins["hello-plugin"]).toEqual({
			version: "1.0.0",
			enabledFeatures: null,
			enabled: true,
		});
		expect(await installedIds()).toEqual([HELLO]);

		for (const enabled of [false, true]) {
			await manager.setPluginEnabled(HELLO, enabled);
			expect((await manager.listInstalledPlugins())[0].entries[0].enabled).toBe(enabled);
			expect((await lock()).plugins["hello-plugin"].enabled).toBe(enabled);
		}

		await manager.uninstallPlugin(HELLO);
		expect(fs.existsSync(entry.installPath)).toBe(false);
		expect(fs.existsSync(path.join(root, "node_modules", "hello-plugin"))).toBe(false);
		expect((await lock()).plugins["hello-plugin"]).toBeUndefined();
		expect(await installedIds()).toEqual([]);
	});

	it("keeps unrelated runtime settings written after uninstall removes its link", async () => {
		await installHelloIn("user");
		await manager.addMarketplace(namedMarketplace(path.join(root, "second"), "second-market", "second"));
		const second = await manager.installPlugin("second", "second-market");
		const target = path.join(root, "node_modules", "hello-plugin");
		const lockPath = path.join(root, "omp-plugins.lock.json");
		const before = await lock();
		before.settings["hello-plugin"] = { owned: true };
		await writePluginRuntimeConfig(lockPath, before);

		const rm = fsp.rm;
		let wroteAfterRemoval = false;
		spyOn(fsp, "rm").mockImplementation(async (file, options) => {
			await rm(file, options);
			if (file !== target || wroteAfterRemoval) return;
			const config = await lock();
			config.plugins.second.enabledFeatures = ["late-feature"];
			config.settings.second = { theme: "late-theme" };
			await writePluginRuntimeConfig(lockPath, config);
			wroteAfterRemoval = true;
		});
		await manager.uninstallPlugin(HELLO);

		expect(wroteAfterRemoval).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
		expect(await manager.listInstalledPlugins()).toEqual([
			{ id: "second@second-market", scope: "user", entries: [second] },
		]);
		expect(await lock()).toEqual({
			plugins: { second: { version: "1.0.0", enabled: true, enabledFeatures: ["late-feature"] } },
			settings: { second: { theme: "late-theme" } },
		});
	});

	it("installs declared dependencies on install and upgrade, and keeps the old copy when one fails", async () => {
		const { source, dependency } = writePluginWithLocalDependency(path.join(root, "marketplace"));
		await manager.addMarketplace(path.join(root, "marketplace"));

		const installed = await manager.installPlugin("widget", "deps-market");
		expect(importCachedDependency(installed.installPath)).toEqual({ exitCode: 0, value: "42" });

		put(path.join(dependency, "index.js"), "export const value = 43;\n");
		const upgraded = await manager.upgradePlugin("widget@deps-market");
		expect(importCachedDependency(upgraded.installPath)).toEqual({ exitCode: 0, value: "43" });

		put(path.join(source, "package.json"), {
			name: "widget",
			version: "1.0.0",
			dependencies: { missing: "file:./vendor/missing" },
		});
		await expect(manager.upgradePlugin("widget@deps-market")).rejects.toThrow(/install dependencies/);
		expect(importCachedDependency(upgraded.installPath)).toEqual({ exitCode: 0, value: "43" });
	});

	it("doctor reports a marketplace plugin whose cached dependencies are missing, and repairs them with fix", async () => {
		writePluginWithLocalDependency(path.join(root, "marketplace"));
		await manager.addMarketplace(path.join(root, "marketplace"));
		const installed = await manager.installPlugin("widget", "deps-market");
		fs.rmSync(path.join(installed.installPath, "node_modules"), { recursive: true, force: true });

		const check = "marketplace:widget@deps-market:dependencies";
		const doctor = pluginManagerAt(root);
		expect(await doctor.doctor()).toContainEqual({
			name: check,
			status: "error",
			message: "Missing dependencies: local-dep",
			fixed: false,
		});
		expect(await doctor.doctor({ fix: true })).toContainEqual({
			name: check,
			status: "ok",
			message: "Installed missing dependencies: local-dep",
			fixed: true,
		});
		expect(importCachedDependency(installed.installPath)).toEqual({ exitCode: 0, value: "42" });
	});

	it("doctor reports a cached plugin whose package.json cannot be read instead of failing", async () => {
		writePluginWithLocalDependency(path.join(root, "marketplace"));
		await manager.addMarketplace(path.join(root, "marketplace"));
		const installed = await manager.installPlugin("widget", "deps-market");
		fs.writeFileSync(path.join(installed.installPath, "package.json"), "{ not json");

		const checks = await pluginManagerAt(root).doctor();
		expect(checks.find(check => check.name === "marketplace:widget@deps-market:dependencies")).toMatchObject({
			status: "error",
			message: expect.stringMatching(/^Cannot read package\.json:/),
		});
	});

	it("doctor checks a project-scope marketplace plugin's declared dependencies too", async () => {
		const marketplace = path.join(root, "marketplace");
		writePluginWithLocalDependency(marketplace);
		const anchor = path.join(root, "anchor");
		const projectPlugins = path.join(anchor, ".omp", "plugins");
		const scoped = createManager(
			path.join(root, "home", ".omp", "plugins"),
			path.join(projectPlugins, "installed_plugins.json"),
		);
		await scoped.addMarketplace(marketplace);
		const installed = await scoped.installPlugin("widget", "deps-market", { scope: "project" });
		fs.rmSync(path.join(installed.installPath, "node_modules"), { recursive: true, force: true });

		const check = "marketplace:widget@deps-market:dependencies";
		const doctor = pluginManagerAt(anchor);
		expect(await doctor.doctor()).toContainEqual({
			name: check,
			status: "error",
			message: "Missing dependencies: local-dep",
			fixed: false,
		});
		expect(await doctor.doctor({ fix: true })).toContainEqual({
			name: check,
			status: "ok",
			message: "Installed missing dependencies: local-dep",
			fixed: true,
		});
		expect(importCachedDependency(installed.installPath)).toEqual({ exitCode: 0, value: "42" });
	});

	it("installs mixed-case plugin names without duplicating them in the npm plugin list", async () => {
		const source = writeMarketplace(
			path.join(root, "mixed"),
			"Mixed-Marketplace",
			[{ name: "No-Manifest" }, { name: "Manifest-Name", version: "2.0.0" }],
			// A Claude-style plugin whose package.json repeats the mixed-case catalog name.
			{ "plugins/Manifest-Name/package.json": { name: "Manifest-Name" } },
		);
		await manager.addMarketplace(source);
		for (const name of ["No-Manifest", "Manifest-Name"]) {
			const entry = await manager.installPlugin(name, "Mixed-Marketplace");
			// Runtime symlink and lock key keep the declared casing, matching the manifest identity.
			expect(realLink(name)).toBe(fs.realpathSync(entry.installPath));
		}

		expect(await lockKeys()).toEqual(["Manifest-Name", "No-Manifest"]);
		expect(await installedIds()).toEqual(["Manifest-Name@Mixed-Marketplace", "No-Manifest@Mixed-Marketplace"]);
		// Both links are marketplace-owned, so PluginManager never lists them as npm plugins (runtime key drift regression).
		expect(await pluginManagerAt(root).list()).toEqual([]);
	});

	it("rejects case-equivalent runtime package names before replacing the installed link", async () => {
		await manager.addMarketplace(namedMarketplace(path.join(root, "upper"), "upper-market", "Foo"));
		await manager.addMarketplace(namedMarketplace(path.join(root, "lower"), "lower-market", "foo"));
		const installed = await manager.installPlugin("Foo", "upper-market");

		await expect(manager.installPlugin("foo", "lower-market")).rejects.toThrow(
			'Runtime package name "foo" conflicts with installed plugin "Foo@upper-market"',
		);
		expect(realLink("Foo")).toBe(fs.realpathSync(installed.installPath));
		expect(await lockKeys()).toEqual(["Foo"]);
		expect(await installedIds()).toEqual(["Foo@upper-market"]);
		expect(fs.existsSync(path.join(root, "cache", "plugins", "lower-market___foo___1.0.0"))).toBe(false);
	});

	it.each(["dependency", "lock"] as const)(
		"rejects a marketplace plugin that case-collides with a package registered via %s",
		async registration => {
			const { pkg, link } = linkPackage(root, "foo", "9.9.9", registration);
			await manager.addMarketplace(namedMarketplace(path.join(root, "upper"), "upper-market", "Foo"));

			await expect(manager.installPlugin("Foo", "upper-market")).rejects.toThrow(
				'Runtime package name "Foo" conflicts with installed package "foo"',
			);
			expect(fs.realpathSync(link)).toBe(fs.realpathSync(pkg));
			expect(linked("Foo")).toBe(false);
			expect(fs.existsSync(path.join(root, "cache", "plugins", "upper-market___Foo___1.0.0"))).toBe(false);
		},
	);

	it("preserves the active cache when a forced reinstall changes to a colliding runtime name", async () => {
		const first = namedMarketplace(path.join(root, "first"), "first-market", "first-plugin", "original-runtime");
		await manager.addMarketplace(first);
		await manager.addMarketplace(
			namedMarketplace(path.join(root, "second"), "second-market", "second-plugin", "taken-runtime"),
		);
		const installed = await manager.installPlugin("first-plugin", "first-market");
		await manager.installPlugin("second-plugin", "second-market");
		const installedReal = fs.realpathSync(installed.installPath);

		// Same cache key, but the source manifest now claims the second plugin's runtime name.
		put(path.join(first, "plugins", "first-plugin", "package.json"), { name: "TAKEN-RUNTIME", version: "1.0.0" });
		await expect(manager.installPlugin("first-plugin", "first-market", { force: true })).rejects.toThrow(
			'Runtime package name "TAKEN-RUNTIME" conflicts with installed plugin "second-plugin@second-market"',
		);

		expect(realLink("original-runtime")).toBe(installedReal);
		expect(await Bun.file(path.join(installed.installPath, "package.json")).json()).toEqual({
			name: "original-runtime",
			version: "1.0.0",
		});
		expect(await installedIds()).toEqual(["first-plugin@first-market", "second-plugin@second-market"]);
		expect(await lockKeys()).toEqual(["original-runtime", "taken-runtime"]);
	});

	it("does not exempt other-scope ownership from the target scope's collision check", async () => {
		await manager.addMarketplace(namedMarketplace(path.join(root, "shared"), "shared-market", "shared"));
		await manager.installPlugin("shared", "shared-market", { scope: "user" });
		// An unrelated linked package named "shared" independently occupies the project scope.
		const { pkg, link } = linkPackage(path.join(root, "project"), "shared", "9.9.9", "lock");

		await expect(manager.installPlugin("shared", "shared-market", { scope: "project" })).rejects.toThrow(
			'Runtime package name "shared" conflicts with installed package "shared"',
		);
		expect(fs.realpathSync(link)).toBe(fs.realpathSync(pkg));
	});

	it("a case-only runtime rename on forced reinstall migrates links, lock keys, features, and settings in both scopes", async () => {
		const source = namedMarketplace(path.join(root, "rename"), "rename-market", "widget", "Widget");
		const project = path.join(root, "project");
		await manager.addMarketplace(source);
		// Same plugin+version in both scopes → both reference the one shared cache.
		await manager.installPlugin("widget", "rename-market", { scope: "user" });
		await manager.installPlugin("widget", "rename-market", { scope: "project" });
		expect([linked("Widget"), linked("Widget", project)]).toEqual([true, true]);
		await editJson(path.join(root, "omp-plugins.lock.json"), current => {
			Object.assign((current.plugins as Record<string, Json>).Widget, {
				enabledFeatures: ["alpha"],
				enabled: false,
			});
			current.settings = { Widget: { theme: "dark" } };
		});

		put(path.join(source, "plugins", "widget", "package.json"), { name: "widget", version: "1.0.0" });
		await manager.installPlugin("widget", "rename-market", { scope: "user", force: true });

		for (const dir of [root, project]) {
			expect([linked("widget", dir), linked("Widget", dir)]).toEqual([true, false]);
			expect(await lockKeys(dir)).toEqual(["widget"]);
		}
		const updated = await lock();
		expect(updated.plugins).toEqual({ widget: { version: "1.0.0", enabledFeatures: ["alpha"], enabled: false } });
		expect(updated.settings).toEqual({ widget: { theme: "dark" } });
		expect(await installedIds()).toEqual(["widget@rename-market", "widget@rename-market"]);
	});

	it.skipIf(process.platform === "win32")(
		"retries a shared rename killed after publishing the user lock but before its registry",
		async () => {
			const source = namedMarketplace(path.join(root, "retry"), "retry-market", "widget");
			const manifest = path.join(source, "plugins", "widget", "package.json");
			const beforeManifest = JSON.stringify({ name: "before-widget", version: "1.0.0", omp: {} });
			const afterManifest = JSON.stringify({ name: "after-widget", version: "1.0.0", omp: {} });
			put(manifest, beforeManifest);
			const home = path.join(root, "home");
			const user = path.join(home, ".omp", "plugins");
			const projectRegistry = path.join(root, "anchor", ".omp", "plugins", "installed_plugins.json");
			const options = managerOptions(user, projectRegistry);
			const writer = new MarketplaceManager(options);
			const id = "widget@retry-market";
			await writer.addMarketplace(source);
			await writer.installPlugin("widget", "retry-market", { scope: "user" });
			const old = await writer.installPlugin("widget", "retry-market", { scope: "project" });
			const lockPath = path.join(user, "omp-plugins.lock.json");
			await editJson(lockPath, current => {
				(current.plugins as Record<string, Json>)["before-widget"].enabledFeatures = ["retained"];
				(current.settings as Record<string, Json>)["before-widget"] = { retained: true };
			});
			put(manifest, afterManifest);

			const managerModule = new URL("../../src/extensibility/plugins/marketplace/manager.ts", import.meta.url);
			const child = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					`
						import { spyOn } from "bun:test";
						import * as fs from "node:fs";
						import { MarketplaceManager } from ${JSON.stringify(managerModule.href)};
						// replaceFileAtomically reads rename from this object, not node:fs/promises.
						const rename = fs.promises.rename;
						spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
							await rename(from, to);
							if (to === ${JSON.stringify(lockPath)}) process.kill(process.pid, "SIGKILL");
						});
						await new MarketplaceManager(${JSON.stringify(options)})
							.installPlugin("widget", "retry-market", { scope: "project", force: true });
					`,
				],
				{ stderr: "pipe", timeout: 20_000 },
			);
			const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			if (child.signalCode !== "SIGKILL") throw new Error(`Writer did not reach the user lock: ${exit}: ${stderr}`);

			const published = (await readInstalledPluginsRegistry(projectRegistry)).plugins[id][0].installPath;
			const newLink = path.join(user, "node_modules", "after-widget");
			expect((await readInstalledPluginsRegistry(options.installedRegistryPath)).plugins[id][0].installPath).toBe(
				old.installPath,
			);
			expect(published).not.toBe(old.installPath);
			expect(fs.realpathSync(newLink)).toBe(fs.realpathSync(published));
			const beforeRetry = await getEnabledPlugins(path.join(root, "before-retry"), { home });
			expect(beforeRetry.map(entry => `${entry.scope}:${entry.name}`).sort()).toEqual([
				"user:after-widget",
				"user:before-widget",
			]);

			const installed = await writer.installPlugin("widget", "retry-market", { scope: "project", force: true });
			const afterRetry = await getEnabledPlugins(path.join(root, "after-retry"), { home });
			expect(afterRetry.map(entry => [entry.scope, entry.name])).toEqual([["user", "after-widget"]]);
			expect(fs.realpathSync(newLink)).toBe(fs.realpathSync(installed.installPath));
			expect((await readInstalledPluginsRegistry(options.installedRegistryPath)).plugins[id][0].installPath).toBe(
				installed.installPath,
			);
			expect((await readInstalledPluginsRegistry(projectRegistry)).plugins[id]).toEqual([installed]);
			expect(fs.readFileSync(path.join(newLink, "package.json"), "utf8")).toBe(afterManifest);
			expect(
				await Promise.allSettled([
					Bun.file(path.join(old.installPath, "package.json")).text(),
					Bun.file(path.join(published, "package.json")).text(),
				]),
			).toEqual([
				{ status: "fulfilled", value: beforeManifest },
				{ status: "fulfilled", value: afterManifest },
			]);
			const runtime = await lock(user);
			expect(Object.keys(runtime.plugins)).toEqual(["after-widget"]);
			expect(runtime.plugins["after-widget"].enabledFeatures).toEqual(["retained"]);
			expect(runtime.settings).toEqual({ "after-widget": { retained: true } });
		},
		30_000,
	);

	it("keeps a user enable completed during a same-name project reinstall", async () => {
		const home = path.join(root, "home");
		const userRoot = path.join(home, ".omp", "plugins");
		const lockPath = path.join(userRoot, "omp-plugins.lock.json");
		const scoped = createManager(userRoot, path.join(root, "project", "installed_plugins.json"));
		await scoped.addMarketplace(mkt);
		await scoped.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		const previous = await scoped.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
		await scoped.setPluginEnabled(HELLO, false, "user");

		const copy = fsp.cp;
		let enabledLock: { dev: bigint; ino: bigint } | undefined;
		spyOn(fsp, "cp").mockImplementation(async (from, to, options) => {
			await copy(from, to, options);
			if (from !== helloFile() || enabledLock !== undefined) return;
			await scoped.setPluginEnabled(HELLO, true, "user");
			enabledLock = await fsp.stat(lockPath, { bigint: true });
		});
		const replacement = await scoped.installPlugin("hello-plugin", "test-marketplace", {
			scope: "project",
			force: true,
		});
		if (!enabledLock) throw new Error("The user enable did not complete during the real copy");

		expect(replacement.installPath).not.toBe(previous.installPath);
		const userInstall = (await scoped.listInstalledPlugins()).find(
			entry => entry.id === HELLO && entry.scope === "user",
		);
		const enabled = await getEnabledPlugins(root, { home });
		const currentLock = await fsp.stat(lockPath, { bigint: true });
		expect({
			listed: userInstall?.entries.map(entry => [entry.enabled, entry.installPath]),
			enabled: enabled.map(entry => [entry.scope, entry.name]),
			linkTarget: fs.realpathSync(path.join(userRoot, "node_modules", "hello-plugin")),
			sameLock: currentLock.dev === enabledLock.dev && currentLock.ino === enabledLock.ino,
		}).toEqual({
			listed: [[true, replacement.installPath]],
			enabled: [["user", "hello-plugin"]],
			linkTarget: fs.realpathSync(replacement.installPath),
			sameLock: true,
		});
	});

	it("rejects a catalog rename whose cache path case-collides with an installed plugin", async () => {
		// Distinct runtime names, so only the cache-path guard can reject the second install.
		const source = namedMarketplace(path.join(root, "case"), "case-mkt", "Foo", "runtime-a");
		await manager.addMarketplace(source);
		await manager.installPlugin("Foo", "case-mkt");
		const { installPath: fooCache } = await manager.installPlugin("Foo", "case-mkt", { force: true });

		// The catalog renames the plugin Foo → foo (case-only).
		fs.rmSync(path.join(source, "plugins", "Foo"), { recursive: true });
		namedMarketplace(source, "case-mkt", "foo", "runtime-b");
		await manager.updateMarketplace("case-mkt");

		await expect(manager.installPlugin("foo", "case-mkt")).rejects.toThrow(
			/case-collides with installed plugin "Foo@case-mkt"/,
		);
		expect((await Bun.file(path.join(fooCache, "package.json")).json()).name).toBe("runtime-a");

		// Both collisions now coexist: the catalog id still differs only by case,
		// and the new source now declares the installed plugin's runtime name.
		put(path.join(source, "plugins", "foo", "package.json"), { name: "runtime-a", version: "1.0.0" });
		const conflict = 'Runtime package name "runtime-a" conflicts with installed plugin "Foo@case-mkt"';
		const attempts = await Promise.allSettled([
			manager.validateInstallPlugin("foo", "case-mkt"),
			manager.installPlugin("foo", "case-mkt"),
		]);
		expect(
			attempts.map(attempt =>
				attempt.status === "rejected" && attempt.reason instanceof Error ? attempt.reason.message : undefined,
			),
		).toEqual([conflict, conflict]);
	});

	it("installPlugin rejects package names that escape node_modules", async () => {
		const source = writeMarketplace(path.join(root, "bad"), "bad-market", [{ name: "bad-package" }], {
			"plugins/bad-package/package.json": { name: "../outside" },
		});
		put(path.join(root, "outside"), "sentinel\n");
		await manager.addMarketplace(source);

		await expect(manager.installPlugin("bad-package", "bad-market")).rejects.toThrow(
			/Invalid marketplace plugin package name/,
		);
		expect(fs.readFileSync(path.join(root, "outside"), "utf8")).toBe("sentinel\n");
		expect(fs.existsSync(path.join(root, "node_modules"))).toBe(false);
		expect(await installedIds()).toEqual([]);
	});

	it.skipIf(process.platform === "win32")("publishes an owned POSIX link for a long package name", async () => {
		const packageName = "w".repeat(214);
		await manager.addMarketplace(namedMarketplace(path.join(root, "long"), "long-market", "widget", packageName));
		const first = await manager.installPlugin("widget", "long-market");
		const second = await manager.installPlugin("widget", "long-market", { force: true });
		expect(second.installPath).not.toBe(first.installPath);
		expect(fs.readdirSync(path.join(root, "node_modules"))).toEqual([packageName]);
		expect(realLink(packageName)).toBe(fs.realpathSync(second.installPath));
	});

	it("exposes a user-scope install to the runtime loader but not to OMP extension roots", async () => {
		const home = path.join(root, "home");
		const pluginsDir = path.join(home, ".omp", "plugins");
		const homeManager = createManager(pluginsDir);
		await homeManager.addMarketplace(mkt);
		await homeManager.installPlugin("hello-plugin", "test-marketplace");

		const enabled = await getEnabledPlugins(root, { home });
		expect(enabled.map(plugin => [plugin.name, plugin.path])).toEqual([
			["hello-plugin", path.join(pluginsDir, "node_modules", "hello-plugin")],
		]);
		const extensionRoots = await listOmpExtensionRoots({
			cwd: home,
			home,
			repoRoot: null,
			extensionRoots: { explicit: [], configured: [], configuredLevel: "user", mode: "merge" },
		});
		expect(extensionRoots).toEqual([]);
	});

	it("exposes a project-scope install to the runtime loader from the project's own plugins root", async () => {
		const home = path.join(root, "home");
		const userPlugins = path.join(home, ".omp", "plugins");
		const anchor = path.join(root, "anchor");
		const projectPlugins = path.join(anchor, ".omp", "plugins");
		fs.mkdirSync(projectPlugins, { recursive: true });
		const scoped = createManager(userPlugins, path.join(projectPlugins, "installed_plugins.json"));
		await scoped.addMarketplace(mkt);
		await scoped.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

		const link = path.join(projectPlugins, "node_modules", "hello-plugin");
		const enabled = await getEnabledPlugins(anchor, { home });
		expect(enabled.map(plugin => [plugin.name, plugin.path])).toEqual([["hello-plugin", link]]);
		expect(fs.realpathSync(link)).toBe(
			fs.realpathSync(path.join(userPlugins, "cache", "plugins", "test-marketplace___hello-plugin___1.0.0")),
		);
		expect((await lock(projectPlugins)).plugins["hello-plugin"]).toEqual({
			version: "1.0.0",
			enabledFeatures: null,
			enabled: true,
		});
		// User-scope runtime tree stays untouched.
		expect(fs.existsSync(path.join(userPlugins, "node_modules", "hello-plugin"))).toBe(false);
		expect(fs.existsSync(path.join(userPlugins, "omp-plugins.lock.json"))).toBe(false);
	});

	it("hides legacy marketplace entries that pre-date the scope field from PluginManager", async () => {
		await installHelloIn("user");
		await editJson(path.join(root, "installed_plugins.json"), registry => {
			const plugins = registry.plugins as Record<string, Json[]>;
			for (const id in plugins) for (const entry of plugins[id]) delete entry.scope;
		});

		const pluginManager = pluginManagerAt(root);
		expect(await pluginManager.list()).toEqual([]);
		expect((await pluginManager.doctor()).filter(check => check.name.includes("hello-plugin"))).toEqual([]);
	});

	it("doctor restores a pruned marketplace link without dropping runtime settings", async () => {
		const home = path.join(root, "home");
		const dir = path.join(home, ".omp", "plugins");
		const marketplace = createManager(dir);
		await marketplace.addMarketplace(mkt);
		await marketplace.installPlugin("hello-plugin", "test-marketplace");
		put(path.join(dir, "package.json"), { dependencies: {} });
		const link = path.join(dir, "node_modules", "hello-plugin");
		const target = fs.realpathSync(link);
		const before = await lock(dir);
		fs.rmSync(path.dirname(link), { recursive: true });
		expect(await getEnabledPlugins(root, { home })).toEqual([]);
		const doctor = pluginManagerAt(dir);
		expect(await doctor.doctor()).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", status: "error" }),
		);
		expect(fs.existsSync(link)).toBe(false);
		const checks = await doctor.doctor({ fix: true });
		expect(checks.filter(check => check.status === "error" && !check.fixed)).toEqual([]);
		expect(fs.realpathSync(link)).toBe(target);
		expect(await lock(dir)).toEqual(before);
		expect((await getEnabledPlugins(root, { home })).map(plugin => plugin.name)).toEqual(["hello-plugin"]);
		expect((await doctor.doctor({ fix: true })).filter(check => check.name.includes("hello-plugin"))).toEqual([]);
	});

	it("doctor still removes unrelated orphans while a marketplace cache is missing", async () => {
		await installHelloIn("user");
		await editJson(path.join(root, "omp-plugins.lock.json"), config => {
			setField(config.plugins as Json, "ghost", { version: "3.0.0", enabledFeatures: null, enabled: true });
		});
		fs.rmSync(realLink("hello-plugin"), { recursive: true });
		expect(await pluginManagerAt(root).doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "orphan:ghost", status: "warning", fixed: true }),
		);
		expect(await lockKeys()).toEqual(["hello-plugin"]);
	});

	it("doctor handles a marketplace plugin without package.json by its catalog name", async () => {
		fs.rmSync(path.join(mkt, "plugins/hello-plugin/package.json"));
		await installHelloIn("user");
		await editJson(path.join(root, "omp-plugins.lock.json"), config => {
			setField(config.plugins as Json, "ghost", { version: "1.0.0", enabledFeatures: null, enabled: true });
		});
		const link = path.join(root, "node_modules", "hello-plugin");
		const target = realLink("hello-plugin");
		const doctor = pluginManagerAt(root);
		expect(await doctor.doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "orphan:ghost", status: "warning", fixed: true }),
		);
		fs.unlinkSync(link);
		expect(await doctor.doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", fixed: true }),
		);
		expect(fs.realpathSync(link)).toBe(target);
		expect(await lockKeys()).toEqual(["hello-plugin"]);
	});

	it("doctor keeps marketplace settings when the cache target is gone", async () => {
		await installHelloIn("user");
		const before = await lock();
		const link = path.join(root, "node_modules", "hello-plugin");
		fs.rmSync(fs.realpathSync(link), { recursive: true });
		expect(await pluginManagerAt(root).doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", status: "error", fixed: false }),
		);
		expect(await lock()).toEqual(before);
	});

	it("keeps scoped settings when the cache no longer identifies the runtime name", async () => {
		put(path.join(mkt, "plugins/hello-plugin/package.json"), { name: "@vendor/hello", version: "1.0.0" });
		await installHelloIn("user");
		await editJson(path.join(root, "omp-plugins.lock.json"), config => {
			config.settings = { "@vendor/hello": { color: "blue" } };
		});
		const before = await lock();
		const link = path.join(root, "node_modules", "@vendor", "hello");
		const cache = fs.realpathSync(link);
		put(path.join(cache, "package.json"), { version: "1.0.0" });
		const doctor = pluginManagerAt(root);
		fs.unlinkSync(link);
		expect(await doctor.doctor({ fix: true })).toContainEqual(
			expect.objectContaining({
				name: "plugin:@vendor/hello",
				status: "error",
				message: expect.stringContaining(HELLO),
			}),
		);
		expect(await lock()).toEqual(before);
		fs.unlinkSync(path.join(cache, "package.json"));
		await doctor.doctor({ fix: true });
		expect(await lock()).toEqual(before);
		fs.rmSync(cache, { recursive: true });
		await doctor.doctor({ fix: true });
		expect(await lock()).toEqual(before);
	});

	it("does not restore a link from an unreadable marketplace manifest", async () => {
		const [installed] = await installHelloIn("user");
		const link = path.join(root, "node_modules", "hello-plugin");
		const manifest = path.join(installed.installPath, "package.json");
		put(manifest, "{");
		fs.unlinkSync(link);
		expect(await pluginManagerAt(root).doctor({ fix: true })).toContainEqual(
			expect.objectContaining({
				name: "marketplace:hello-plugin:link",
				message: expect.stringContaining(manifest),
				fixed: false,
			}),
		);
		expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
	});

	it("doctor leaves a directory occupying a marketplace link intact", async () => {
		await installHelloIn("user");
		const link = path.join(root, "node_modules", "hello-plugin");
		fs.unlinkSync(link);
		put(path.join(link, "package.json"), { name: "hello-plugin", version: "9.9.9", omp: { tools: "tools" } });
		fs.mkdirSync(path.join(link, "tools"));
		expect(await pluginManagerAt(root).doctor()).toContainEqual(
			expect.objectContaining({ name: "plugin:hello-plugin", status: "ok", message: "v9.9.9" }),
		);
		put(path.join(root, "package.json"), { dependencies: {} });
		expect(await pluginManagerAt(root).doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", status: "error", fixed: false }),
		);
		expect((await Bun.file(path.join(link, "package.json")).json()).version).toBe("9.9.9");
	});

	it("keeps same-name local runtime links visible to PluginManager", async () => {
		await installHelloIn("user");
		const localPlugin = path.join(root, "local-dev-plugin");
		put(path.join(localPlugin, "package.json"), { name: "hello-plugin", version: "9.9.9", omp: { tools: "tools" } });
		fs.mkdirSync(path.join(localPlugin, "tools"));
		const link = path.join(root, "node_modules", "hello-plugin");
		const pluginManager = pluginManagerAt(root);
		await pluginManager.link(localPlugin);
		expect((await pluginManager.list()).map(plugin => `${plugin.name}@${plugin.version}`)).toEqual([
			"hello-plugin@9.9.9",
		]);
		expect(await pluginManager.doctor()).toContainEqual({
			name: "plugin:hello-plugin",
			status: "ok",
			message: "v9.9.9",
		});

		fs.unlinkSync(link);
		const before = await lock();
		expect(await pluginManager.doctor({ fix: true })).toContainEqual(
			expect.objectContaining({ name: "marketplace:hello-plugin:link", status: "error", fixed: false }),
		);
		expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
		expect(await lock()).toEqual(before);
	});

	it("installPlugin embeds config-only LSP/DAP metadata, keeping YAML files YAML", async () => {
		const lspServers = { "csharp-ls": { command: "csharp-ls", extensionToLanguage: { ".cs": "csharp" } } };
		const dapAdapters = { "ruby-debug": { command: "ruby-debug-adapter", fileTypes: [".rb"] } };
		const source = writeMarketplace(
			path.join(root, "config"),
			"config-market",
			[
				{ name: "csharp-lsp", lspServers },
				{ name: "ruby-dap", dapAdapters },
				{ name: "ruby-dap-yaml", dapAdapters: "dap.yaml" },
			],
			{ "plugins/ruby-dap-yaml/dap.yaml": "adapters:\n  ruby-debug:\n    command: ruby-debug-adapter\n" },
		);
		await manager.addMarketplace(source);
		const install = async (name: string) => (await manager.installPlugin(name, "config-market")).installPath;

		expect(await Bun.file(path.join(await install("csharp-lsp"), ".lsp.json")).json()).toEqual({
			servers: lspServers,
		});
		expect(await Bun.file(path.join(await install("ruby-dap"), ".dap.json")).json()).toEqual({
			adapters: dapAdapters,
		});
		const yamlDir = await install("ruby-dap-yaml");
		expect(fs.existsSync(path.join(yamlDir, ".dap.json"))).toBe(false);
		expect(fs.readFileSync(path.join(yamlDir, ".dap.yaml"), "utf8")).toContain("ruby-debug-adapter");

		const pluginManager = pluginManagerAt(root);
		expect(await pluginManager.list()).toEqual([]);
		expect((await pluginManager.doctor()).filter(check => /csharp|ruby/.test(check.name))).toEqual([]);
	});

	it("reinstall requires force, and force publishes a new copy that keeps the previous copy and enabled state", async () => {
		const [first] = await installHelloIn("user");
		await expect(installHello()).rejects.toThrow(/already installed/);
		await manager.setPluginEnabled(HELLO, false);
		const extension = path.join("extensions", "index.ts");
		const originalSource = fs.readFileSync(path.join(first.installPath, extension), "utf8");
		const replacementSource = "export default function () {};\n";
		put(helloFile(extension), replacementSource);

		const second = await installHello({ force: true });
		expect(second.installPath).not.toBe(first.installPath);
		expect(realLink("hello-plugin")).toBe(fs.realpathSync(second.installPath));
		expect(fs.readFileSync(path.join(root, "node_modules", "hello-plugin", extension), "utf8")).toBe(
			replacementSource,
		);
		expect((await lock()).plugins["hello-plugin"].enabled).toBe(false);
		expect(await manager.listInstalledPlugins()).toEqual([{ id: HELLO, scope: "user", entries: [second] }]);
		expect(fs.readFileSync(path.join(first.installPath, extension), "utf8")).toBe(originalSource);
	});

	it("preserves runtime settings written while a forced reinstall copies the plugin", async () => {
		await installHelloIn("user");
		const lockPath = path.join(root, "omp-plugins.lock.json");
		const copy = fsp.cp;
		let wroteDuringCopy = false;
		spyOn(fsp, "cp").mockImplementation(async (from, to, options) => {
			await copy(from, to, options);
			if (from !== helloFile() || wroteDuringCopy) return;
			const config = await lock();
			config.plugins["hello-plugin"].enabled = false;
			config.plugins["hello-plugin"].enabledFeatures = ["late-feature"];
			config.settings["hello-plugin"] = { theme: "late-theme" };
			await writePluginRuntimeConfig(lockPath, config);
			wroteDuringCopy = true;
		});
		await installHello({ force: true });

		expect(wroteDuringCopy).toBe(true);
		expect(await lock()).toEqual({
			plugins: { "hello-plugin": { version: "1.0.0", enabled: false, enabledFeatures: ["late-feature"] } },
			settings: { "hello-plugin": { theme: "late-theme" } },
		});
	});

	it("moves a reinstalled user plugin to the end of the installed list", async () => {
		await installHelloIn("user");
		await manager.addMarketplace(namedMarketplace(path.join(root, "second"), "second-market", "second"));
		const second = await manager.installPlugin("second", "second-market", { scope: "user" });
		expect((await manager.listInstalledPlugins()).map(plugin => plugin.id)).toEqual([HELLO, "second@second-market"]);

		const replacement = await installHello({ scope: "user", force: true });

		expect(await manager.listInstalledPlugins()).toEqual([
			{ id: "second@second-market", scope: "user", entries: [second] },
			{ id: HELLO, scope: "user", entries: [replacement] },
		]);
	});

	it("validateInstallPlugin checks preconditions without mutating registries", async () => {
		await addHello();
		const validate = (options?: { force?: boolean; scope?: Scope }) =>
			manager.validateInstallPlugin("hello-plugin", "test-marketplace", options);
		await expect(validate({ scope: "project" })).resolves.toBeUndefined();
		expect(await registered("project")).toBeUndefined();

		await installHello();
		await expect(validate()).rejects.toThrow(/already installed/);
		await expect(validate({ force: true })).resolves.toBeUndefined();
		await setCatalogEntry("lspServers", "../outside.json");
		await expect(validate({ force: true })).rejects.toThrow(/lspServers path escapes the plugin directory/);
	});

	// ── Scopes ────────────────────────────────────────────────────────────

	it("a plugin in both scopes needs an explicit scope; user-scope uninstall keeps the shared cache", async () => {
		const [, projectEntry] = await installHelloIn("user", "project");
		expect((await registered("user"))?.[0].installPath).toBe(projectEntry.installPath);
		// Each mutating op refuses the ambiguous target before touching any state.
		for (const run of [
			() => manager.uninstallPlugin(HELLO),
			() => manager.uninstallPlugin(HELLO, undefined, { dryRun: true }),
			() => manager.setPluginEnabled(HELLO, false),
			() => manager.upgradePlugin(HELLO),
		]) {
			await expect(run()).rejects.toThrow(/both user and project scope/);
		}
		await manager.uninstallPlugin(HELLO, "user", { dryRun: true });

		// Each scope's install lands only in its own registry.
		expect(await registered("user")).toHaveLength(1);
		expect(await registered("project")).toHaveLength(1);
		const installed = await manager.listInstalledPlugins();
		expect(installed.find(plugin => plugin.scope === "user")?.shadowedBy).toBe("project");

		await manager.uninstallPlugin(HELLO, "user");
		expect(await registered("user")).toBeUndefined();
		expect((await registered("project"))?.[0].scope).toBe("project");
		expect(fs.existsSync(projectEntry.installPath)).toBe(true);
		await expect(manager.uninstallPlugin(HELLO, "user", { dryRun: true })).rejects.toThrow(
			/not installed in user scope/,
		);
	});

	it("repoints both active scopes without changing a different indexed project's copy", async () => {
		const source = namedMarketplace(path.join(root, "same"), "same-market", "widget");
		const contents = path.join(source, "plugins", "widget", "contents.txt");
		put(contents, "old");
		await manager.addMarketplace(source);
		const indexedRoot = path.join(root, "indexed");
		const indexedRegistry = path.join(indexedRoot, "installed_plugins.json");
		const indexed = await createManager(root, indexedRegistry).installPlugin("widget", "same-market", {
			scope: "project",
		});
		await manager.installPlugin("widget", "same-market", { scope: "user" });
		const active = await manager.installPlugin("widget", "same-market", { scope: "project" });
		const oldRegistry = fs.readFileSync(indexedRegistry, "utf8");
		const oldLock = fs.readFileSync(path.join(indexedRoot, "omp-plugins.lock.json"), "utf8");
		const indexedLink = path.join(indexedRoot, "node_modules", "widget");
		const oldLink = fs.readlinkSync(indexedLink);
		put(contents, "new");

		const replacement = await manager.installPlugin("widget", "same-market", { scope: "user", force: true });
		expect(replacement.installPath).not.toBe(active.installPath);
		for (const dir of [root, path.join(root, "project")]) {
			const registry = await readInstalledPluginsRegistry(path.join(dir, "installed_plugins.json"));
			expect(registry.plugins["widget@same-market"]?.[0].installPath).toBe(replacement.installPath);
			const link = path.join(dir, "node_modules", "widget");
			expect(fs.realpathSync(link)).toBe(fs.realpathSync(replacement.installPath));
			expect(fs.readFileSync(path.join(link, "contents.txt"), "utf8")).toBe("new");
		}
		expect(fs.readFileSync(path.join(active.installPath, "contents.txt"), "utf8")).toBe("old");
		expect(fs.readFileSync(indexedRegistry, "utf8")).toBe(oldRegistry);
		expect(fs.readFileSync(path.join(indexedRoot, "omp-plugins.lock.json"), "utf8")).toBe(oldLock);
		expect(fs.readlinkSync(indexedLink)).toBe(oldLink);
		expect(fs.realpathSync(indexedLink)).toBe(fs.realpathSync(indexed.installPath));
		expect(fs.readFileSync(path.join(indexedLink, "contents.txt"), "utf8")).toBe("old");
	});

	it("rejects a malformed current project index without publishing a cache copy", async () => {
		const [previous] = await installHelloIn("project");
		const indexPath = path.join(root, "project_registries.json");
		put(indexPath, "{");

		const [attempt] = await Promise.allSettled([installHello({ scope: "project", force: true })]);
		expect(await registered("project")).toEqual([previous]);
		expect(fs.realpathSync(path.join(root, "project", "node_modules", "hello-plugin"))).toBe(
			fs.realpathSync(previous.installPath),
		);
		expect({
			outcome: attempt.status,
			identifiesIndex: attempt.status === "rejected" && String(attempt.reason).includes(indexPath),
			cacheEntries: fs.readdirSync(path.dirname(previous.installPath)).sort(),
		}).toEqual({ outcome: "rejected", identifiesIndex: true, cacheEntries: [path.basename(previous.installPath)] });
	});

	it("outside the project, project installs are refused and user-scope uninstall keeps the project's cache", async () => {
		const [, projectEntry] = await installHelloIn("user", "project");
		const outside = createManager(root);
		await expect(outside.installPlugin("hello-plugin", "test-marketplace", { scope: "project" })).rejects.toThrow(
			/project directory/,
		);
		await outside.uninstallPlugin(HELLO, "user");
		expect(fs.existsSync(projectEntry.installPath)).toBe(true);

		// Once the project drops it too, nothing references the cache dir and it is collected.
		await manager.uninstallPlugin(HELLO, "project");
		expect(fs.existsSync(projectEntry.installPath)).toBe(false);
	});

	const helloCopies = () =>
		fs
			.readdirSync(path.join(root, "cache", "plugins"))
			.filter(name => name.startsWith("test-marketplace___hello-plugin___"))
			.sort();

	it.each<[string, () => Promise<unknown>]>([
		["of a plugin installed in both scopes", async () => {}],
		[
			"after three forced reinstalls",
			async () => {
				for (let i = 0; i < 3; i++) await installHello({ scope: "user", force: true });
			},
		],
		[
			"after an upgrade across both scopes",
			async () => {
				await setPluginJsonVersion("2.0.0");
				await manager.upgradePluginAcrossScopes(HELLO);
			},
		],
	])("uninstall from every scope removes every cached copy %s", async (_label, change) => {
		await installHelloIn("user", "project");
		await change();
		expect(helloCopies().length).toBeGreaterThan(0);

		await manager.uninstallPlugin(HELLO, "user");
		const kept = (await registered("project"))?.[0].installPath;
		expect(kept !== undefined && fs.existsSync(kept)).toBe(true);
		expect(fs.realpathSync(path.join(root, "project", "node_modules", "hello-plugin"))).toBe(
			fs.realpathSync(kept as string),
		);

		await manager.uninstallPlugin(HELLO, "project");
		expect(helloCopies()).toEqual([]);
	});

	it.skipIf(process.platform === "win32")(
		"uninstall keeps another plugin's cache copy and a link spelled like a copy",
		async () => {
			await installHelloIn("user");
			const cacheDir = path.join(root, "cache", "plugins");
			fs.mkdirSync(path.join(cacheDir, "test-marketplace___hello-plugin-extra___1.0.0"));
			const outside = fs.mkdtempSync(path.join(root, "outside-"));
			fs.symlinkSync(outside, path.join(cacheDir, "test-marketplace___hello-plugin___1.0.0@abcdef"), "dir");

			await manager.uninstallPlugin(HELLO, "user");
			expect(fs.readdirSync(cacheDir).sort()).toEqual([
				"test-marketplace___hello-plugin-extra___1.0.0",
				"test-marketplace___hello-plugin___1.0.0@abcdef",
			]);
			expect(fs.existsSync(outside)).toBe(true);
		},
	);

	it("uninstall keeps another version's copy that a project missing from the index still uses", async () => {
		const [projectEntry] = await installHelloIn("project");
		// Model a project install predating the user-level index.
		fs.unlinkSync(path.join(root, "project_registries.json"));
		await setPluginJsonVersion("2.0.0");
		const outside = createManager(root);
		await outside.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });

		await outside.uninstallPlugin(HELLO, "user");
		expect(helloCopies()).toEqual([path.basename(projectEntry.installPath)]);
		expect(fs.realpathSync(path.join(root, "project", "node_modules", "hello-plugin"))).toBe(
			fs.realpathSync(projectEntry.installPath),
		);
	});

	it("keeps a previous same-version copy for a project missing from the index", async () => {
		const source = namedMarketplace(path.join(root, "unindexed"), "unindexed-market", "widget");
		const contents = path.join(source, "plugins", "widget", "contents.txt");
		put(contents, "old");
		await manager.addMarketplace(source);
		await manager.installPlugin("widget", "unindexed-market", { scope: "user" });
		const previous = await manager.installPlugin("widget", "unindexed-market", { scope: "project" });
		// Model a project install predating the user-level index.
		fs.unlinkSync(path.join(root, "project_registries.json"));
		const projectRegistry = path.join(root, "project", "installed_plugins.json");
		const oldRegistry = fs.readFileSync(projectRegistry, "utf8");
		put(contents, "new");

		const replacement = await createManager(root).installPlugin("widget", "unindexed-market", {
			scope: "user",
			force: true,
		});
		expect(replacement.installPath).not.toBe(previous.installPath);
		const userRegistry = await readInstalledPluginsRegistry(path.join(root, "installed_plugins.json"));
		expect(userRegistry.plugins["widget@unindexed-market"]).toEqual([replacement]);
		expect(realLink("widget")).toBe(fs.realpathSync(replacement.installPath));
		expect(fs.readFileSync(path.join(root, "node_modules", "widget", "contents.txt"), "utf8")).toBe("new");
		expect(fs.readFileSync(projectRegistry, "utf8")).toBe(oldRegistry);
		const projectLink = path.join(root, "project", "node_modules", "widget");
		expect(fs.readFileSync(path.join(projectLink, "contents.txt"), "utf8")).toBe("old");
		expect(fs.realpathSync(projectLink)).toBe(fs.realpathSync(previous.installPath));
	});

	it.skipIf(process.platform === "win32")(
		"keeps a retired copy addressed only by an indexed runtime lock link",
		async () => {
			const [, installed] = await installHelloIn("user", "project");
			const projectRoot = path.join(root, "project");
			const registryPath = path.join(projectRoot, "installed_plugins.json");
			const emptyRegistry = JSON.stringify({ version: 2, plugins: {} });
			put(registryPath, emptyRegistry);
			const linkPath = path.join(projectRoot, "node_modules", "hello-plugin");
			const cacheAlias = path.join(root, "cache-alias");
			fs.symlinkSync(path.dirname(installed.installPath), cacheAlias, "dir");
			const alias = path.join(cacheAlias, path.basename(installed.installPath));
			fs.unlinkSync(linkPath);
			fs.symlinkSync(alias, linkPath, "dir");
			expect(fs.realpathSync(linkPath)).toBe(fs.realpathSync(installed.installPath));

			await createManager(root).uninstallPlugin(HELLO, "user");

			expect(fs.readFileSync(registryPath, "utf8")).toBe(emptyRegistry);
			expect(fs.readlinkSync(linkPath)).toBe(alias);
			expect(await Bun.file(path.join(linkPath, "package.json")).json()).toMatchObject({ name: "hello-plugin" });
		},
	);

	it("keeps a retired copy when an indexed project's registry is malformed", async () => {
		const [, installed] = await installHelloIn("user", "project");
		const projectRoot = path.join(root, "project");
		const registryPath = path.join(projectRoot, "installed_plugins.json");
		put(registryPath, "{");
		fs.rmSync(path.join(projectRoot, "omp-plugins.lock.json"));

		await createManager(root).uninstallPlugin(HELLO, "user");

		expect(fs.readFileSync(registryPath, "utf8")).toBe("{");
		expect(await Bun.file(path.join(installed.installPath, "package.json")).json()).toMatchObject({
			name: "hello-plugin",
		});
	});

	// ── Updates ───────────────────────────────────────────────────────────

	it.each<[string, (() => Promise<void>) | undefined, (() => Promise<void>) | undefined, typeof UPDATE]>([
		[
			"reports a plugin.json bump when the catalog entry has no version",
			() => setCatalogEntry("version", undefined),
			() => setPluginJsonVersion("2.0.0"),
			UPDATE,
		],
		[
			"falls back to the catalog entry version when plugin.json has none",
			() => setPluginJsonVersion(undefined),
			() => setCatalogEntry("version", "2.0.0"),
			UPDATE,
		],
		[
			"lets plugin.json override a newer catalog entry version",
			() => setCatalogEntry("version", "9.9.9"),
			undefined,
			[],
		],
		[
			"skips plugins whose catalog side declares no version",
			undefined,
			async () => {
				await setCatalogEntry("version", undefined);
				await setPluginJsonVersion(undefined);
				await setVersion(helloFile("package.json"), undefined);
			},
			[],
		],
		["skips a missing catalog", undefined, async () => fs.unlinkSync(await catalogPath()), []],
	])("checkForUpdates %s", async (_name, beforeInstall, afterInstall, expected) => {
		await addHello();
		await beforeInstall?.();
		expect((await installHello()).version).toBe("1.0.0");
		await afterInstall?.();
		expect(await manager.checkForUpdates()).toEqual(expected);
	});

	it("upgradePlugin keeps the scope and names the new version in the registry before removing old files", async () => {
		const [first] = await installHelloIn("project");
		await setPluginJsonVersion("2.0.0");
		// A running session that reads the registry while the old directory goes must still find the plugin.
		const registeredAtRemoval: string[][] = [];
		const rm = fsp.rm;
		spyOn(fsp, "rm").mockImplementation(async (target, options) => {
			if (target === first.installPath) {
				registeredAtRemoval.push(((await registered("project")) ?? []).map(entry => entry.version));
			}
			return rm(target, options);
		});

		const entry = await manager.upgradePlugin(HELLO);
		expect([entry.scope, entry.version]).toEqual(["project", "2.0.0"]);
		expect(registeredAtRemoval).toEqual([["2.0.0"]]);
		expect(fs.existsSync(first.installPath)).toBe(false);
		expect((await manager.listInstalledPlugins()).map(plugin => plugin.entries[0].version)).toEqual(["2.0.0"]);
	});

	it.each([false, true])(
		"honors a contained local runtime link during cache retirement (points to retired copy: %s)",
		async protectsRetired => {
			const [previous] = await installHelloIn("user");
			const localName = "~local";
			const localPath = path.join(root, "local-plugin");
			const target = protectsRetired ? previous.installPath : localPath;
			if (!protectsRetired)
				put(path.join(localPath, "package.json"), { name: localName, version: "1.0.0", omp: {} });
			const link = path.join(root, "node_modules", localName);
			fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
			const config = await lock();
			const linkedState = { version: "1.0.0", enabledFeatures: null, enabled: true };
			config.plugins[localName] = linkedState;
			await writePluginRuntimeConfig(path.join(root, "omp-plugins.lock.json"), config);
			const linkedDirectory = fs.realpathSync(link);
			await setPluginJsonVersion("2.0.0");

			const upgraded = await manager.upgradePlugin(HELLO);

			expect(upgraded.version).toBe("2.0.0");
			expect((await lock()).plugins[localName]).toEqual(linkedState);
			expect(fs.existsSync(previous.installPath)).toBe(protectsRetired);
			expect(fs.realpathSync(link)).toBe(linkedDirectory);
		},
	);

	it("keeps an upgrade committed when removing its retired cache directory is denied", async () => {
		let invalidations = 0;
		manager = new MarketplaceManager({
			...managerOptions(root, path.join(root, "project", "installed_plugins.json")),
			clearPluginRootsCache: () => {
				invalidations++;
			},
		});
		const [previous] = await installHelloIn("user");
		await setPluginJsonVersion("2.0.0");
		const invalidationsBefore = invalidations;
		const rm = fsp.rm;
		let denied = false;
		spyOn(fsp, "rm").mockImplementation(async (target, options) => {
			if (target === previous.installPath && !denied) {
				denied = true;
				throw Object.assign(new Error("retired cache removal denied"), { code: "EACCES" });
			}
			await rm(target, options);
		});
		const [attempt] = await Promise.allSettled([manager.upgradePlugin(HELLO)]);

		expect(denied).toBe(true);
		expect(fs.existsSync(previous.installPath)).toBe(true);
		const [current] = (await registered("user")) ?? [];
		expect(current.version).toBe("2.0.0");
		expect(realLink("hello-plugin")).toBe(fs.realpathSync(current.installPath));
		expect({
			outcome: attempt.status,
			returned: attempt.status === "fulfilled" ? attempt.value : undefined,
			invalidations: invalidations - invalidationsBefore,
		}).toEqual({ outcome: "fulfilled", returned: current, invalidations: 1 });
	});

	/** Leaves the runtime link and lock on a published 2.0.0 copy while the registry still names 1.0.0. */
	async function leavePublishedUpgradeBeforeRegistry(): Promise<string> {
		const [previous] = await installHelloIn("user");
		await setPluginJsonVersion("2.0.0");
		await setVersion(helloFile("package.json"), "2.0.0");
		const cacheDir = path.dirname(previous.installPath);
		const canonical = await cachePlugin(helloFile(), cacheDir, "test-marketplace", "hello-plugin", "2.0.0");
		const published = await cachePlugin(helloFile(), cacheDir, "test-marketplace", "hello-plugin", "2.0.0");
		expect(published.startsWith(`${canonical}@`)).toBe(true);
		const link = path.join(root, "node_modules", "hello-plugin");
		fs.rmSync(link, { recursive: true });
		fs.symlinkSync(published, link, process.platform === "win32" ? "junction" : "dir");
		const config = await lock();
		config.plugins["hello-plugin"].version = "2.0.0";
		await writePluginRuntimeConfig(path.join(root, "omp-plugins.lock.json"), config);
		expect(await registered("user")).toEqual([previous]);
		expect(previous.version).toBe("1.0.0");
		expect(fs.realpathSync(link)).toBe(fs.realpathSync(published));
		expect(await Bun.file(path.join(link, "package.json")).json()).toMatchObject({ version: "2.0.0" });
		return link;
	}

	it("retries an interrupted upgrade when the catalog now selects a different version", async () => {
		const link = await leavePublishedUpgradeBeforeRegistry();
		await setPluginJsonVersion("3.0.0");
		await setVersion(helloFile("package.json"), "3.0.0");

		const replacement = await installHello({ force: true });
		expect(replacement.version).toBe("3.0.0");
		expect(await registered("user")).toEqual([replacement]);
		expect(fs.realpathSync(link)).toBe(fs.realpathSync(replacement.installPath));
		expect(await Bun.file(path.join(link, "package.json")).json()).toMatchObject({ version: "3.0.0" });
		expect((await lock()).plugins["hello-plugin"].version).toBe("3.0.0");
	});

	it("uninstalls the runtime key left by an interrupted upgrade before its registry switch", async () => {
		const link = await leavePublishedUpgradeBeforeRegistry();
		await manager.uninstallPlugin(HELLO);
		expect(await installedIds()).toEqual([]);
		expect((await lock()).plugins).toEqual({});
		expect(fs.readdirSync(path.dirname(link))).not.toContain(path.basename(link));
	});

	it("user-scope upgrade outside the project keeps the old cache dir a project install links to", async () => {
		const [, projectEntry] = await installHelloIn("user", "project");
		await setPluginJsonVersion("2.0.0");

		const upgraded = await createManager(root).upgradePlugin(HELLO, "user");
		expect(upgraded.installPath).not.toBe(projectEntry.installPath);
		expect(fs.existsSync(projectEntry.installPath)).toBe(true);
	});

	it("upgradeAllPlugins upgrades only outdated plugins", async () => {
		await installHelloIn("user");
		// A registered plugin with no catalog entry is skipped by the update check.
		const now = new Date().toISOString();
		await editJson(path.join(root, "installed_plugins.json"), registry => {
			(registry.plugins as Json)["phantom-plugin@test-marketplace"] = [
				{ scope: "user", installPath: "/nonexistent", version: "1.0.0", installedAt: now, lastUpdated: now },
			];
		});
		await setPluginJsonVersion("2.0.0");

		expect(await manager.upgradeAllPlugins()).toEqual(UPDATE);
	});

	it("upgradePluginAcrossScopes upgrades every scope", async () => {
		await installHelloIn("user", "project");
		await setPluginJsonVersion("2.0.0");

		const entries = await manager.upgradePluginAcrossScopes(HELLO);
		expect(entries.map(entry => [entry.scope, entry.version]).sort()).toEqual([
			["project", "2.0.0"],
			["user", "2.0.0"],
		]);
	});

	it("same-version upgrade across scopes returns the final live entries in scope order", async () => {
		const [, previous] = await installHelloIn("user", "project");

		const entries = await manager.upgradePluginAcrossScopes(HELLO);
		expect(entries.map(entry => entry.scope)).toEqual(["project", "user"]);
		expect(entries[0].installPath).toBe(entries[1].installPath);
		expect(entries[0].installPath).not.toBe(previous.installPath);
		for (const entry of entries) {
			const dir = entry.scope === "project" ? path.join(root, "project") : root;
			expect(await registered(entry.scope)).toEqual([entry]);
			expect(fs.realpathSync(path.join(dir, "node_modules", "hello-plugin"))).toBe(
				fs.realpathSync(entry.installPath),
			);
		}
	});

	it("refreshStaleMarketplaces reaps abandoned clones and re-fetches only marketplaces older than 24 hours", async () => {
		await addHello();
		// Drift the cached catalog away from its source (1.0.0).
		await setCatalogEntry("version", "2.0.0");
		const cachedVersion = async () => (await Bun.file(await catalogPath()).json()).plugins[0].version;
		const cacheDir = path.join(root, "cache", "marketplaces");
		const abandoned = path.join(cacheDir, `.tmp-clone-${Date.now() - 31 * 60 * 1000}`);
		const active = path.join(cacheDir, `.tmp-clone-${Date.now()}-inflight`);
		for (const dir of [abandoned, active]) put(path.join(dir, "catalog"), "in flight");

		await manager.refreshStaleMarketplaces();
		expect(fs.existsSync(abandoned)).toBe(false);
		expect(fs.readFileSync(path.join(active, "catalog"), "utf8")).toBe("in flight");
		expect(await cachedVersion()).toBe("2.0.0");

		const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
		await editJson(path.join(root, "marketplaces.json"), registry => {
			(registry.marketplaces as Json[])[0].updatedAt = stale;
		});
		await manager.refreshStaleMarketplaces();
		expect(await cachedVersion()).toBe("1.0.0");
	});
});
