import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { listOmpExtensionRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { getEnabledPlugins } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import {
	cachePlugin,
	MarketplaceManager,
	readInstalledPluginsRegistry,
	readMarketplacesRegistry,
	writeMarketplacesRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { writePluginRuntimeConfig } from "../../src/extensibility/plugins/runtime-config";

// Minimal marketplace fixture, built once into a temp dir (see beforeAll). It carries only
// what these tests assert — one plugin entry plus a plugin.json whose version takes precedence
// over the entry's — so each install's recursive cache copy stays a single file rather than the
// full shared fixture.
let FIXTURE_DIR: string;

function buildMinimalFixture(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-fixture-"));
	const pluginDir = path.join(root, "plugins", "hello-plugin");
	fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
	fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
	fs.mkdirSync(path.join(pluginDir, "extensions"), { recursive: true });
	fs.writeFileSync(
		path.join(root, ".claude-plugin", "marketplace.json"),
		JSON.stringify({
			name: "test-marketplace",
			owner: { name: "Test Author", email: "test@example.com" },
			metadata: { description: "A test marketplace for unit tests", version: "1.0.0" },
			plugins: [
				{
					name: "hello-plugin",
					source: "./plugins/hello-plugin",
					description: "A test plugin that greets",
					version: "1.0.0",
				},
			],
		}),
	);
	// Takes precedence over the catalog entry version (Claude Code's manifest precedence).
	fs.writeFileSync(
		path.join(pluginDir, ".claude-plugin", "plugin.json"),
		JSON.stringify({ name: "hello-plugin", version: "1.0.0" }),
	);
	fs.writeFileSync(
		path.join(pluginDir, "package.json"),
		JSON.stringify({
			name: "hello-plugin",
			version: "1.0.0",
			omp: { extensions: ["./extensions"] },
		}),
	);
	fs.writeFileSync(path.join(pluginDir, "extensions", "index.ts"), "export default {};\n");
	return root;
}

function buildNamedMarketplace(root: string, marketplaceName: string, pluginName: string): string {
	const pluginDir = path.join(root, "plugins", pluginName);
	fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
	fs.mkdirSync(pluginDir, { recursive: true });
	fs.writeFileSync(
		path.join(root, ".claude-plugin", "marketplace.json"),
		JSON.stringify({
			name: marketplaceName,
			owner: { name: "Test Author" },
			plugins: [{ name: pluginName, source: `./plugins/${pluginName}`, version: "1.0.0" }],
		}),
	);
	fs.writeFileSync(path.join(pluginDir, "package.json"), JSON.stringify({ name: pluginName, version: "1.0.0" }));
	return root;
}

function hasExactEntry(dirPath: string, entry: string): boolean {
	return fs.readdirSync(dirPath).includes(entry);
}

// ── Test helper ───────────────────────────────────────────────────────────────

interface TestContext {
	manager: MarketplaceManager;
	tmpDir: string;
	/** Incremented each time clearPluginRootsCache is called. */
	clearCount: () => number;
}

function createTestContext(): TestContext {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-test-"));

	const dirs = {
		mktRegistry: path.join(tmpDir, "marketplaces.json"),
		instRegistry: path.join(tmpDir, "installed_plugins.json"),
		// Distinct runtime root from user scope, mirroring production (~/.omp/plugins vs <project>/.omp/plugins).
		projectInstRegistry: path.join(tmpDir, "project", "installed_plugins.json"),
		mktCache: path.join(tmpDir, "cache", "marketplaces"),
		plugCache: path.join(tmpDir, "cache", "plugins"),
	};

	let count = 0;

	const manager = new MarketplaceManager({
		marketplacesRegistryPath: dirs.mktRegistry,
		installedRegistryPath: dirs.instRegistry,
		projectInstalledRegistryPath: dirs.projectInstRegistry,
		marketplacesCacheDir: dirs.mktCache,
		pluginsCacheDir: dirs.plugCache,
		clearPluginRootsCache: () => {
			count++;
		},
	});

	return { manager, tmpDir, clearCount: () => count };
}

/** Shares `ctx`'s user-level paths but has no project registry, like running omp outside the project. */
function createOutsideProjectManager(tmpDir: string): MarketplaceManager {
	return new MarketplaceManager({
		marketplacesRegistryPath: path.join(tmpDir, "marketplaces.json"),
		installedRegistryPath: path.join(tmpDir, "installed_plugins.json"),
		marketplacesCacheDir: path.join(tmpDir, "cache", "marketplaces"),
		pluginsCacheDir: path.join(tmpDir, "cache", "plugins"),
	});
}

function mockPluginManagerPaths(root: string) {
	return [
		spyOn(piUtils, "getPluginsDir").mockReturnValue(root),
		spyOn(piUtils, "getPluginsNodeModules").mockReturnValue(path.join(root, "node_modules")),
		spyOn(piUtils, "getPluginsPackageJson").mockReturnValue(path.join(root, "package.json")),
		spyOn(piUtils, "getPluginsLockfile").mockReturnValue(path.join(root, "omp-plugins.lock.json")),
		spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(path.join(root, "plugin-overrides.json")),
	];
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("MarketplaceManager", () => {
	let ctx: TestContext;

	beforeAll(() => {
		FIXTURE_DIR = buildMinimalFixture();
	});

	afterAll(() => {
		removeSyncWithRetries(FIXTURE_DIR);
	});

	beforeEach(() => {
		ctx = createTestContext();
	});

	afterEach(() => {
		removeSyncWithRetries(ctx.tmpDir);
	});

	// ── Marketplace lifecycle ──────────────────────────────────────────────

	it("addMarketplace with local fixture → appears in listMarketplaces", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);

		const list = await ctx.manager.listMarketplaces();
		expect(list).toHaveLength(1);
		expect(list[0].name).toBe("test-marketplace");
	});

	it("addMarketplace with duplicate name → throws", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await expect(ctx.manager.addMarketplace(FIXTURE_DIR)).rejects.toThrow(/already exists/);
	});

	it("rejects a case-equivalent marketplace before replacing its cache", async () => {
		const existing = await ctx.manager.addMarketplace(FIXTURE_DIR);
		const cachedCatalog = await Bun.file(existing.catalogPath).text();
		const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					name: "Test-Marketplace",
					owner: { name: "Test Author" },
					plugins: [],
				}),
			),
		);

		try {
			await expect(ctx.manager.addMarketplace("https://example.com/marketplace.json")).rejects.toThrow(
				'conflicts with existing marketplace "test-marketplace"',
			);
			expect(await Bun.file(existing.catalogPath).text()).toBe(cachedCatalog);
			expect(hasExactEntry(path.join(ctx.tmpDir, "cache", "marketplaces"), "Test-Marketplace")).toBe(false);
			expect(await ctx.manager.listMarketplaces()).toHaveLength(1);
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("removeMarketplace → gone from list and catalog cache removed", async () => {
		const entry = await ctx.manager.addMarketplace(FIXTURE_DIR);

		// Catalog file should exist in cache
		expect(fs.existsSync(entry.catalogPath)).toBe(true);

		await ctx.manager.removeMarketplace("test-marketplace");

		const list = await ctx.manager.listMarketplaces();
		expect(list).toHaveLength(0);

		// Catalog cache dir should be gone
		const catalogDir = path.dirname(entry.catalogPath);
		expect(fs.existsSync(catalogDir)).toBe(false);
	});

	it("updateMarketplace on nonexistent marketplace → throws", async () => {
		await expect(ctx.manager.updateMarketplace("ghost")).rejects.toThrow(/not found/);
	});

	it("updateMarketplace re-fetches and updates updatedAt", async () => {
		const added = await ctx.manager.addMarketplace(FIXTURE_DIR);

		const updated = await ctx.manager.updateMarketplace("test-marketplace");
		expect(updated.addedAt).toBe(added.addedAt);
		// updatedAt must be at or after addedAt
		expect(new Date(updated.updatedAt) >= new Date(added.addedAt)).toBe(true);
	});

	it("updateMarketplace expands a home-relative catalog path", async () => {
		const fakeHome = fs.mkdtempSync(path.join(ctx.tmpDir, "home-"));
		const homedirSpy = spyOn(os, "homedir").mockReturnValue(fakeHome);
		const registryPath = path.join(ctx.tmpDir, "marketplaces.json");
		const originalCwd = process.cwd();
		const cwd = path.join(ctx.tmpDir, "cwd");

		try {
			const added = await ctx.manager.addMarketplace(FIXTURE_DIR);
			const catalogPath = "~/.omp/plugins/cache/marketplaces/test-marketplace/marketplace.json";
			const registry = await readMarketplacesRegistry(registryPath);
			await writeMarketplacesRegistry(registryPath, {
				...registry,
				marketplaces: [{ ...added, catalogPath }],
			});
			fs.mkdirSync(cwd);
			process.chdir(cwd);

			await ctx.manager.updateMarketplace("test-marketplace");

			expect(fs.existsSync(path.join(fakeHome, catalogPath.slice(2)))).toBe(true);
			expect(fs.existsSync(path.join(cwd, catalogPath))).toBe(false);
		} finally {
			process.chdir(originalCwd);
			homedirSpy.mockRestore();
		}
	});

	// ── Plugin discovery ───────────────────────────────────────────────────

	it("listAvailablePlugins → returns catalog entries", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		const plugins = await ctx.manager.listAvailablePlugins();
		expect(plugins).toHaveLength(1);
		expect(plugins[0].name).toBe("hello-plugin");
	});

	it("listAvailablePlugins(marketplace) → filtered to that marketplace", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		const plugins = await ctx.manager.listAvailablePlugins("test-marketplace");
		expect(plugins).toHaveLength(1);
		expect(plugins[0].name).toBe("hello-plugin");
	});

	it("listAvailablePlugins(unknown) → throws", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await expect(ctx.manager.listAvailablePlugins("no-such")).rejects.toThrow(/not found/);
	});

	// ── Install ────────────────────────────────────────────────────────────

	it("installPlugin → plugin in cache + in registry", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		const instEntry = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

		expect(instEntry.scope).toBe("user");
		expect(fs.existsSync(instEntry.installPath)).toBe(true);
		const linkPath = path.join(ctx.tmpDir, "node_modules", "hello-plugin");
		expect(fs.realpathSync(linkPath)).toBe(fs.realpathSync(instEntry.installPath));

		const runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(runtimeConfig.plugins["hello-plugin"]).toEqual({
			version: "1.0.0",
			enabledFeatures: null,
			enabled: true,
		});

		const installed = await ctx.manager.listInstalledPlugins();
		expect(installed).toHaveLength(1);
		expect(installed[0].id).toBe("hello-plugin@test-marketplace");
	});

	it("installs mixed-case plugin names without duplicating them in the npm plugin list", async () => {
		const marketplaceDir = path.join(ctx.tmpDir, "mixed-case-marketplace");
		const noManifestDir = path.join(marketplaceDir, "plugins", "No-Manifest");
		const manifestDir = path.join(marketplaceDir, "plugins", "Manifest-Name");
		fs.mkdirSync(path.join(marketplaceDir, ".claude-plugin"), { recursive: true });
		fs.mkdirSync(noManifestDir, { recursive: true });
		fs.mkdirSync(manifestDir, { recursive: true });
		await Bun.write(
			path.join(marketplaceDir, ".claude-plugin", "marketplace.json"),
			`${JSON.stringify(
				{
					name: "Mixed-Marketplace",
					owner: { name: "Test Author" },
					plugins: [
						{ name: "No-Manifest", source: "./plugins/No-Manifest", version: "1.0.0" },
						{ name: "Manifest-Name", source: "./plugins/Manifest-Name", version: "2.0.0" },
					],
				},
				null,
				2,
			)}\n`,
		);
		// A Claude-style plugin whose package.json repeats the mixed-case catalog name.
		await Bun.write(path.join(manifestDir, "package.json"), `${JSON.stringify({ name: "Manifest-Name" })}\n`);

		await ctx.manager.addMarketplace(marketplaceDir);
		const noManifest = await ctx.manager.installPlugin("No-Manifest", "Mixed-Marketplace");
		const manifest = await ctx.manager.installPlugin("Manifest-Name", "Mixed-Marketplace");

		// Runtime symlink and lock key keep the declared casing, matching the manifest identity.
		expect(fs.realpathSync(path.join(ctx.tmpDir, "node_modules", "No-Manifest"))).toBe(
			fs.realpathSync(noManifest.installPath),
		);
		expect(fs.realpathSync(path.join(ctx.tmpDir, "node_modules", "Manifest-Name"))).toBe(
			fs.realpathSync(manifest.installPath),
		);
		const runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(Object.keys(runtimeConfig.plugins).sort()).toEqual(["Manifest-Name", "No-Manifest"]);
		const installed = await ctx.manager.listInstalledPlugins();
		expect(installed.map(plugin => plugin.id).sort()).toEqual([
			"Manifest-Name@Mixed-Marketplace",
			"No-Manifest@Mixed-Marketplace",
		]);

		// Both links are recognized as marketplace-owned, so PluginManager never
		// surfaces them as duplicate npm plugins (the runtime key drift regression).
		const spies = mockPluginManagerPaths(ctx.tmpDir);
		try {
			const plugins = await new PluginManager(ctx.tmpDir).list();
			expect(plugins.map(plugin => plugin.name)).toEqual([]);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("rejects case-equivalent runtime package names before replacing the installed link", async () => {
		const upperMarketplace = buildNamedMarketplace(path.join(ctx.tmpDir, "upper-marketplace"), "upper-market", "Foo");
		const lowerMarketplace = buildNamedMarketplace(path.join(ctx.tmpDir, "lower-marketplace"), "lower-market", "foo");
		await ctx.manager.addMarketplace(upperMarketplace);
		await ctx.manager.addMarketplace(lowerMarketplace);
		const installed = await ctx.manager.installPlugin("Foo", "upper-market");
		const linkPath = path.join(ctx.tmpDir, "node_modules", "Foo");
		const installedRealpath = fs.realpathSync(installed.installPath);

		await expect(ctx.manager.installPlugin("foo", "lower-market")).rejects.toThrow(
			'Runtime package name "foo" conflicts with installed plugin "Foo@upper-market"',
		);
		expect(fs.realpathSync(linkPath)).toBe(installedRealpath);
		const runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(Object.keys(runtimeConfig.plugins)).toEqual(["Foo"]);
		expect((await ctx.manager.listInstalledPlugins()).map(plugin => plugin.id)).toEqual(["Foo@upper-market"]);
		expect(fs.existsSync(path.join(ctx.tmpDir, "cache", "plugins", "lower-market___foo___1.0.0"))).toBe(false);
	});

	it("rejects a marketplace plugin that case-collides with an npm-managed dependency", async () => {
		// An ordinary npm plugin recorded in the runtime root package.json + node_modules.
		const npmPackage = path.join(ctx.tmpDir, "npm-foo");
		fs.mkdirSync(npmPackage, { recursive: true });
		fs.writeFileSync(path.join(npmPackage, "package.json"), JSON.stringify({ name: "foo", version: "9.9.9" }));
		fs.writeFileSync(path.join(ctx.tmpDir, "package.json"), JSON.stringify({ dependencies: { foo: "9.9.9" } }));
		const npmLink = path.join(ctx.tmpDir, "node_modules", "foo");
		fs.mkdirSync(path.dirname(npmLink), { recursive: true });
		fs.symlinkSync(npmPackage, npmLink, "dir");

		const marketplaceDir = buildNamedMarketplace(path.join(ctx.tmpDir, "upper-marketplace"), "upper-market", "Foo");
		await ctx.manager.addMarketplace(marketplaceDir);

		await expect(ctx.manager.installPlugin("Foo", "upper-market")).rejects.toThrow(
			'Runtime package name "Foo" conflicts with installed package "foo"',
		);
		// The npm-managed link is untouched and no marketplace cache was left behind.
		expect(fs.realpathSync(npmLink)).toBe(fs.realpathSync(npmPackage));
		expect(hasExactEntry(path.join(ctx.tmpDir, "node_modules"), "Foo")).toBe(false);
		expect(fs.existsSync(path.join(ctx.tmpDir, "cache", "plugins", "upper-market___Foo___1.0.0"))).toBe(false);
	});

	it("preserves the active cache when a forced reinstall changes to a colliding runtime name", async () => {
		const firstMarketplace = buildNamedMarketplace(
			path.join(ctx.tmpDir, "first-marketplace"),
			"first-market",
			"first-plugin",
		);
		const secondMarketplace = buildNamedMarketplace(
			path.join(ctx.tmpDir, "second-marketplace"),
			"second-market",
			"second-plugin",
		);
		const firstSourcePackage = path.join(firstMarketplace, "plugins", "first-plugin", "package.json");
		const secondSourcePackage = path.join(secondMarketplace, "plugins", "second-plugin", "package.json");
		fs.writeFileSync(firstSourcePackage, JSON.stringify({ name: "original-runtime", version: "1.0.0" }));
		fs.writeFileSync(secondSourcePackage, JSON.stringify({ name: "taken-runtime", version: "1.0.0" }));
		await ctx.manager.addMarketplace(firstMarketplace);
		await ctx.manager.addMarketplace(secondMarketplace);
		const first = await ctx.manager.installPlugin("first-plugin", "first-market");
		await ctx.manager.installPlugin("second-plugin", "second-market");
		const firstLink = path.join(ctx.tmpDir, "node_modules", "original-runtime");
		const firstRealpath = fs.realpathSync(first.installPath);

		// Same marketplace/plugin/version cache key, but the source manifest now
		// claims a runtime name owned by the second installed plugin.
		fs.writeFileSync(firstSourcePackage, JSON.stringify({ name: "TAKEN-RUNTIME", version: "1.0.0" }));
		await expect(ctx.manager.installPlugin("first-plugin", "first-market", { force: true })).rejects.toThrow(
			'Runtime package name "TAKEN-RUNTIME" conflicts with installed plugin "second-plugin@second-market"',
		);

		expect(fs.realpathSync(firstLink)).toBe(firstRealpath);
		expect(await Bun.file(path.join(first.installPath, "package.json")).json()).toEqual({
			name: "original-runtime",
			version: "1.0.0",
		});
		expect((await ctx.manager.listInstalledPlugins()).map(plugin => plugin.id).sort()).toEqual([
			"first-plugin@first-market",
			"second-plugin@second-market",
		]);
		const runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(Object.keys(runtimeConfig.plugins).sort()).toEqual(["original-runtime", "taken-runtime"]);
	});

	it("rejects a marketplace plugin that case-collides with a linked plugin", async () => {
		// A linked plugin is recorded only in the runtime config + node_modules link,
		// with no installed_plugins entry and no package.json dependency.
		const linkedPackage = path.join(ctx.tmpDir, "linked-foo");
		fs.mkdirSync(linkedPackage, { recursive: true });
		fs.writeFileSync(path.join(linkedPackage, "package.json"), JSON.stringify({ name: "foo", version: "1.2.3" }));
		const linkedLink = path.join(ctx.tmpDir, "node_modules", "foo");
		fs.mkdirSync(path.dirname(linkedLink), { recursive: true });
		fs.symlinkSync(linkedPackage, linkedLink, "dir");
		fs.writeFileSync(
			path.join(ctx.tmpDir, "omp-plugins.lock.json"),
			JSON.stringify({ plugins: { foo: { version: "1.2.3", enabledFeatures: null, enabled: true } }, settings: {} }),
		);

		const marketplaceDir = buildNamedMarketplace(path.join(ctx.tmpDir, "upper-marketplace"), "upper-market", "Foo");
		await ctx.manager.addMarketplace(marketplaceDir);

		await expect(ctx.manager.installPlugin("Foo", "upper-market")).rejects.toThrow(
			'Runtime package name "Foo" conflicts with installed package "foo"',
		);
		expect(fs.realpathSync(linkedLink)).toBe(fs.realpathSync(linkedPackage));
		expect(hasExactEntry(path.join(ctx.tmpDir, "node_modules"), "Foo")).toBe(false);
		expect(fs.existsSync(path.join(ctx.tmpDir, "cache", "plugins", "upper-market___Foo___1.0.0"))).toBe(false);
	});

	it("force reinstall that changes only the runtime-name case drops the stale key", async () => {
		const marketplaceDir = buildNamedMarketplace(
			path.join(ctx.tmpDir, "rename-marketplace"),
			"rename-market",
			"widget",
		);
		const sourcePackage = path.join(marketplaceDir, "plugins", "widget", "package.json");
		fs.writeFileSync(sourcePackage, JSON.stringify({ name: "Widget", version: "1.0.0" }));
		await ctx.manager.addMarketplace(marketplaceDir);
		await ctx.manager.installPlugin("widget", "rename-market");
		expect(hasExactEntry(path.join(ctx.tmpDir, "node_modules"), "Widget")).toBe(true);

		// Same marketplace/plugin/version cache key; only the manifest's runtime-name casing changes.
		fs.writeFileSync(sourcePackage, JSON.stringify({ name: "widget", version: "1.0.0" }));
		await ctx.manager.installPlugin("widget", "rename-market", { force: true });

		expect(hasExactEntry(path.join(ctx.tmpDir, "node_modules"), "widget")).toBe(true);
		// The stale mixed-case link and lockfile key are removed, not left stranded.
		expect(hasExactEntry(path.join(ctx.tmpDir, "node_modules"), "Widget")).toBe(false);
		const runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(Object.keys(runtimeConfig.plugins)).toEqual(["widget"]);
		expect((await ctx.manager.listInstalledPlugins()).map(plugin => plugin.id)).toEqual(["widget@rename-market"]);
	});

	it("does not exempt other-scope ownership from the target scope's collision check", async () => {
		const marketplaceDir = buildNamedMarketplace(
			path.join(ctx.tmpDir, "shared-marketplace"),
			"shared-market",
			"shared",
		);
		await ctx.manager.addMarketplace(marketplaceDir);
		// The same plugin id is installed in the user scope; its runtime name is "shared".
		await ctx.manager.installPlugin("shared", "shared-market", { scope: "user" });

		// An unrelated linked package named "shared" independently occupies the project scope.
		const projectRoot = path.join(ctx.tmpDir, "project");
		const linkedPackage = path.join(ctx.tmpDir, "linked-shared");
		fs.mkdirSync(linkedPackage, { recursive: true });
		fs.writeFileSync(path.join(linkedPackage, "package.json"), JSON.stringify({ name: "shared", version: "9.9.9" }));
		const linkedLink = path.join(projectRoot, "node_modules", "shared");
		fs.mkdirSync(path.dirname(linkedLink), { recursive: true });
		fs.symlinkSync(linkedPackage, linkedLink, "dir");
		fs.writeFileSync(
			path.join(projectRoot, "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: { shared: { version: "9.9.9", enabledFeatures: null, enabled: true } },
				settings: {},
			}),
		);

		// The user-scope ownership must NOT exempt the project scope: installing the
		// same plugin id there is rejected so the unrelated project link is preserved.
		await expect(ctx.manager.installPlugin("shared", "shared-market", { scope: "project" })).rejects.toThrow(
			'Runtime package name "shared" conflicts with installed package "shared"',
		);
		expect(fs.realpathSync(linkedLink)).toBe(fs.realpathSync(linkedPackage));
	});

	it("migrates the other scope's runtime key when a shared-cache reinstall renames", async () => {
		const marketplaceDir = buildNamedMarketplace(
			path.join(ctx.tmpDir, "gadget-marketplace"),
			"gadget-market",
			"gadget",
		);
		const sourcePackage = path.join(marketplaceDir, "plugins", "gadget", "package.json");
		fs.writeFileSync(sourcePackage, JSON.stringify({ name: "Gadget", version: "1.0.0" }));
		await ctx.manager.addMarketplace(marketplaceDir);
		// Same plugin+version in both scopes → both reference the one shared cache.
		await ctx.manager.installPlugin("gadget", "gadget-market", { scope: "user" });
		await ctx.manager.installPlugin("gadget", "gadget-market", { scope: "project" });
		const projectRoot = path.join(ctx.tmpDir, "project");
		expect(hasExactEntry(path.join(ctx.tmpDir, "node_modules"), "Gadget")).toBe(true);
		expect(hasExactEntry(path.join(projectRoot, "node_modules"), "Gadget")).toBe(true);

		// Force reinstall in the user scope with only the manifest name casing changed.
		fs.writeFileSync(sourcePackage, JSON.stringify({ name: "gadget", version: "1.0.0" }));
		await ctx.manager.installPlugin("gadget", "gadget-market", { scope: "user", force: true });

		// Both scopes resolve the shared cache under the new name — no stale link or key.
		expect(hasExactEntry(path.join(ctx.tmpDir, "node_modules"), "gadget")).toBe(true);
		expect(hasExactEntry(path.join(ctx.tmpDir, "node_modules"), "Gadget")).toBe(false);
		expect(hasExactEntry(path.join(projectRoot, "node_modules"), "gadget")).toBe(true);
		expect(hasExactEntry(path.join(projectRoot, "node_modules"), "Gadget")).toBe(false);
		const userConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(Object.keys(userConfig.plugins)).toEqual(["gadget"]);
		const projectConfig = await Bun.file(path.join(projectRoot, "omp-plugins.lock.json")).json();
		expect(Object.keys(projectConfig.plugins)).toEqual(["gadget"]);
	});

	it.skipIf(process.platform === "win32")(
		"retries a shared rename killed after publishing the user lock but before its registry",
		async () => {
			const marketplaceDir = buildNamedMarketplace(path.join(ctx.tmpDir, "retry-market"), "retry-market", "widget");
			const source = path.join(marketplaceDir, "plugins", "widget", "package.json");
			const manifest = { version: "1.0.0", omp: {} };
			const beforeManifest = JSON.stringify({ ...manifest, name: "before-widget" });
			const afterManifest = JSON.stringify({ ...manifest, name: "after-widget" });
			await Bun.write(source, beforeManifest);
			const home = path.join(ctx.tmpDir, "home");
			const user = path.join(home, ".omp", "plugins");
			const project = path.join(ctx.tmpDir, "project", ".omp", "plugins");
			const options = {
				marketplacesRegistryPath: path.join(ctx.tmpDir, "marketplaces.json"),
				installedRegistryPath: path.join(user, "installed_plugins.json"),
				projectInstalledRegistryPath: path.join(project, "installed_plugins.json"),
				marketplacesCacheDir: path.join(ctx.tmpDir, "cache", "marketplaces"),
				pluginsCacheDir: path.join(ctx.tmpDir, "cache", "plugins"),
			};
			const manager = new MarketplaceManager(options);
			const id = "widget@retry-market";
			await manager.addMarketplace(marketplaceDir);
			await manager.installPlugin("widget", "retry-market", { scope: "user" });
			const old = await manager.installPlugin("widget", "retry-market", { scope: "project" });
			const lockPath = path.join(user, "omp-plugins.lock.json");
			const oldLock = await Bun.file(lockPath).json();
			oldLock.plugins["before-widget"].enabledFeatures = ["retained"];
			oldLock.settings["before-widget"] = { retained: true };
			await Bun.write(lockPath, JSON.stringify(oldLock));
			await Bun.write(source, afterManifest);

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

			const userRegistry = await readInstalledPluginsRegistry(options.installedRegistryPath);
			const projectRegistry = await readInstalledPluginsRegistry(options.projectInstalledRegistryPath);
			const published = projectRegistry.plugins[id][0].installPath;
			const newLink = path.join(user, "node_modules", "after-widget");
			expect(userRegistry.plugins[id][0].installPath).toBe(old.installPath);
			expect(published).not.toBe(old.installPath);
			expect(await fsp.realpath(newLink)).toBe(await fsp.realpath(published));
			const beforeRetry = await getEnabledPlugins(path.join(ctx.tmpDir, "before-retry"), { home });
			expect(beforeRetry.map(entry => `${entry.scope}:${entry.name}`).sort()).toEqual([
				"user:after-widget",
				"user:before-widget",
			]);

			const installed = await manager.installPlugin("widget", "retry-market", { scope: "project", force: true });
			const afterRetry = await getEnabledPlugins(path.join(ctx.tmpDir, "after-retry"), { home });
			expect(afterRetry.map(entry => [entry.scope, entry.name])).toEqual([["user", "after-widget"]]);
			expect(await fsp.realpath(newLink)).toBe(await fsp.realpath(installed.installPath));
			expect((await readInstalledPluginsRegistry(options.installedRegistryPath)).plugins[id][0].installPath).toBe(
				installed.installPath,
			);
			expect((await readInstalledPluginsRegistry(options.projectInstalledRegistryPath)).plugins[id]).toEqual([
				installed,
			]);
			expect(await Bun.file(path.join(newLink, "package.json")).text()).toBe(afterManifest);
			expect(
				await Promise.allSettled([
					Bun.file(path.join(old.installPath, "package.json")).text(),
					Bun.file(path.join(published, "package.json")).text(),
				]),
			).toEqual([
				{ status: "fulfilled", value: beforeManifest },
				{ status: "fulfilled", value: afterManifest },
			]);
			const lock = await Bun.file(lockPath).json();
			expect(Object.keys(lock.plugins)).toEqual(["after-widget"]);
			expect(lock.plugins["after-widget"].enabledFeatures).toEqual(["retained"]);
			expect(lock.settings).toEqual({ "after-widget": { retained: true } });
		},
		30_000,
	);

	it("repoints both active scopes without changing a different indexed project's copy", async () => {
		const marketplaceDir = buildNamedMarketplace(path.join(ctx.tmpDir, "same-market"), "same-market", "widget");
		const source = path.join(marketplaceDir, "plugins", "widget");
		await Bun.write(path.join(source, "contents.txt"), "old");
		await ctx.manager.addMarketplace(marketplaceDir);
		const indexedRoot = path.join(ctx.tmpDir, "indexed");
		const indexedRegistry = path.join(indexedRoot, "installed_plugins.json");
		const indexedManager = new MarketplaceManager({
			marketplacesRegistryPath: path.join(ctx.tmpDir, "marketplaces.json"),
			installedRegistryPath: path.join(ctx.tmpDir, "installed_plugins.json"),
			projectInstalledRegistryPath: indexedRegistry,
			marketplacesCacheDir: path.join(ctx.tmpDir, "cache", "marketplaces"),
			pluginsCacheDir: path.join(ctx.tmpDir, "cache", "plugins"),
		});
		const indexed = await indexedManager.installPlugin("widget", "same-market", { scope: "project" });
		await ctx.manager.installPlugin("widget", "same-market", { scope: "user" });
		const active = await ctx.manager.installPlugin("widget", "same-market", { scope: "project" });
		const oldRegistry = await Bun.file(indexedRegistry).text();
		const oldLock = await Bun.file(path.join(indexedRoot, "omp-plugins.lock.json")).text();
		const indexedLink = path.join(indexedRoot, "node_modules", "widget");
		const oldLink = await fsp.readlink(indexedLink);
		await Bun.write(path.join(source, "contents.txt"), "new");

		const replacement = await ctx.manager.installPlugin("widget", "same-market", { scope: "user", force: true });
		expect(replacement.installPath).not.toBe(active.installPath);
		for (const root of [ctx.tmpDir, path.join(ctx.tmpDir, "project")]) {
			const registry = await readInstalledPluginsRegistry(path.join(root, "installed_plugins.json"));
			expect(registry.plugins["widget@same-market"]?.[0].installPath).toBe(replacement.installPath);
			const link = path.join(root, "node_modules", "widget");
			expect(await fsp.realpath(link)).toBe(await fsp.realpath(replacement.installPath));
			expect(await Bun.file(path.join(link, "contents.txt")).text()).toBe("new");
		}
		await expect(Bun.file(path.join(active.installPath, "contents.txt")).text()).resolves.toBe("old");
		expect(await Bun.file(indexedRegistry).text()).toBe(oldRegistry);
		expect(await Bun.file(path.join(indexedRoot, "omp-plugins.lock.json")).text()).toBe(oldLock);
		expect(await fsp.readlink(indexedLink)).toBe(oldLink);
		expect(await fsp.realpath(indexedLink)).toBe(await fsp.realpath(indexed.installPath));
		expect(await Bun.file(path.join(indexedLink, "contents.txt")).text()).toBe("old");
	});

	it("keeps a previous same-version copy for a project missing from the index", async () => {
		const marketplace = buildNamedMarketplace(
			path.join(ctx.tmpDir, "unindexed-market"),
			"unindexed-market",
			"widget",
		);
		const contents = path.join(marketplace, "plugins", "widget", "contents.txt");
		await Bun.write(contents, "old");
		await ctx.manager.addMarketplace(marketplace);
		await ctx.manager.installPlugin("widget", "unindexed-market", { scope: "user" });
		const previous = await ctx.manager.installPlugin("widget", "unindexed-market", { scope: "project" });
		// Model a project install predating the user-level index.
		await fsp.unlink(path.join(ctx.tmpDir, "project_registries.json"));
		const projectRoot = path.join(ctx.tmpDir, "project");
		const projectRegistry = path.join(projectRoot, "installed_plugins.json");
		const oldRegistry = await Bun.file(projectRegistry).text();
		await Bun.write(contents, "new");

		const replacement = await createOutsideProjectManager(ctx.tmpDir).installPlugin("widget", "unindexed-market", {
			scope: "user",
			force: true,
		});
		expect(replacement.installPath).not.toBe(previous.installPath);
		const userRegistry = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "installed_plugins.json"));
		expect(userRegistry.plugins["widget@unindexed-market"]).toEqual([replacement]);
		const userLink = path.join(ctx.tmpDir, "node_modules", "widget");
		expect(await fsp.realpath(userLink)).toBe(await fsp.realpath(replacement.installPath));
		expect(await Bun.file(path.join(userLink, "contents.txt")).text()).toBe("new");
		expect(await Bun.file(projectRegistry).text()).toBe(oldRegistry);
		const projectLink = path.join(projectRoot, "node_modules", "widget");
		await expect(Bun.file(path.join(projectLink, "contents.txt")).text()).resolves.toBe("old");
		expect(await fsp.realpath(projectLink)).toBe(await fsp.realpath(previous.installPath));
	});

	it("keeps a user enable completed during a same-name project reinstall", async () => {
		const home = path.join(ctx.tmpDir, "home");
		const userRoot = path.join(home, ".omp", "plugins");
		const lockPath = path.join(userRoot, "omp-plugins.lock.json");
		const manager = new MarketplaceManager({
			marketplacesRegistryPath: path.join(ctx.tmpDir, "marketplaces.json"),
			installedRegistryPath: path.join(userRoot, "installed_plugins.json"),
			projectInstalledRegistryPath: path.join(ctx.tmpDir, "project", "installed_plugins.json"),
			marketplacesCacheDir: path.join(ctx.tmpDir, "cache", "marketplaces"),
			pluginsCacheDir: path.join(ctx.tmpDir, "cache", "plugins"),
		});
		const id = "hello-plugin@test-marketplace";
		await manager.addMarketplace(FIXTURE_DIR);
		await manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		const previous = await manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
		await manager.setPluginEnabled(id, false, "user");

		const source = path.join(FIXTURE_DIR, "plugins", "hello-plugin");
		const copy = fsp.cp;
		let enabledLock: { dev: bigint; ino: bigint } | undefined;
		const hook = spyOn(fsp, "cp").mockImplementation(async (from, to, options) => {
			await copy(from, to, options);
			if (from !== source || enabledLock !== undefined) return;
			await manager.setPluginEnabled(id, true, "user");
			enabledLock = await fsp.stat(lockPath, { bigint: true });
		});
		const replacement = await manager
			.installPlugin("hello-plugin", "test-marketplace", { scope: "project", force: true })
			.finally(() => hook.mockRestore());
		if (!enabledLock) throw new Error("The user enable did not complete during the real copy");

		expect(replacement.installPath).not.toBe(previous.installPath);
		const user = (await manager.listInstalledPlugins()).find(entry => entry.id === id && entry.scope === "user");
		const enabled = await getEnabledPlugins(ctx.tmpDir, { home });
		const lock = await fsp.stat(lockPath, { bigint: true });
		const link = path.join(userRoot, "node_modules", "hello-plugin");
		expect({
			listed: user?.entries.map(entry => [entry.enabled, entry.installPath]),
			enabled: enabled.map(entry => [entry.scope, entry.name]),
			linkTarget: await fsp.realpath(link),
			sameLock: lock.dev === enabledLock.dev && lock.ino === enabledLock.ino,
		}).toEqual({
			listed: [[true, replacement.installPath]],
			enabled: [["user", "hello-plugin"]],
			linkTarget: await fsp.realpath(replacement.installPath),
			sameLock: true,
		});
	});

	it.skipIf(process.platform === "win32")("publishes an owned POSIX link for a long package name", async () => {
		const marketplaceDir = buildNamedMarketplace(path.join(ctx.tmpDir, "long-market"), "long-market", "widget");
		const packageName = "w".repeat(214);
		const manifest = path.join(marketplaceDir, "plugins", "widget", "package.json");
		await Bun.write(manifest, JSON.stringify({ name: packageName, version: "1.0.0", omp: {} }));
		await ctx.manager.addMarketplace(marketplaceDir);
		const first = await ctx.manager.installPlugin("widget", "long-market");
		const second = await ctx.manager.installPlugin("widget", "long-market", { force: true });
		const modules = path.join(ctx.tmpDir, "node_modules");
		expect(second.installPath).not.toBe(first.installPath);
		expect(await fsp.readdir(modules)).toEqual([packageName]);
		expect(await fsp.realpath(path.join(modules, packageName))).toBe(await fsp.realpath(second.installPath));
	});

	it("rejects a catalog rename whose cache path case-collides with an installed plugin", async () => {
		const marketplaceDir = buildNamedMarketplace(path.join(ctx.tmpDir, "case-marketplace"), "case-mkt", "Foo");
		// Distinct runtime package names so the runtime-name guard does not fire —
		// only the cache-path collision should reject the second install.
		fs.writeFileSync(
			path.join(marketplaceDir, "plugins", "Foo", "package.json"),
			JSON.stringify({ name: "runtime-a", version: "1.0.0" }),
		);
		await ctx.manager.addMarketplace(marketplaceDir);
		await ctx.manager.installPlugin("Foo", "case-mkt");
		const { installPath: fooCache } = await ctx.manager.installPlugin("Foo", "case-mkt", { force: true });
		expect(fs.existsSync(fooCache)).toBe(true);

		// The catalog renames the plugin Foo → foo (case-only) with a non-colliding runtime name.
		fs.rmSync(path.join(marketplaceDir, "plugins", "Foo"), { recursive: true, force: true });
		const fooDir = path.join(marketplaceDir, "plugins", "foo");
		fs.mkdirSync(fooDir, { recursive: true });
		fs.writeFileSync(path.join(fooDir, "package.json"), JSON.stringify({ name: "runtime-b", version: "1.0.0" }));
		fs.writeFileSync(
			path.join(marketplaceDir, ".claude-plugin", "marketplace.json"),
			JSON.stringify({
				name: "case-mkt",
				owner: { name: "Test Author" },
				plugins: [{ name: "foo", source: "./plugins/foo", version: "1.0.0" }],
			}),
		);
		await ctx.manager.updateMarketplace("case-mkt");

		await expect(ctx.manager.installPlugin("foo", "case-mkt")).rejects.toThrow(
			/case-collides with installed plugin "Foo@case-mkt"/,
		);
		// The still-installed Foo cache is untouched (not clobbered by the rejected foo install).
		const fooPkg = await Bun.file(path.join(fooCache, "package.json")).json();
		expect(fooPkg.name).toBe("runtime-a");

		// Both collisions now coexist: the catalog id still differs only by case,
		// and the new source now declares the installed plugin's runtime name.
		await Bun.write(path.join(fooDir, "package.json"), JSON.stringify({ name: "runtime-a", version: "1.0.0" }));
		const conflict = 'Runtime package name "runtime-a" conflicts with installed plugin "Foo@case-mkt"';
		const attempts = await Promise.allSettled([
			ctx.manager.validateInstallPlugin("foo", "case-mkt"),
			ctx.manager.installPlugin("foo", "case-mkt"),
		]);
		expect(
			attempts.map(attempt =>
				attempt.status === "rejected" && attempt.reason instanceof Error ? attempt.reason.message : undefined,
			),
		).toEqual([conflict, conflict]);
	});

	it("preserves feature selection and settings across a case-only rename", async () => {
		const marketplaceDir = buildNamedMarketplace(path.join(ctx.tmpDir, "cfg-marketplace"), "cfg-market", "widget");
		const sourcePackage = path.join(marketplaceDir, "plugins", "widget", "package.json");
		fs.writeFileSync(sourcePackage, JSON.stringify({ name: "Widget", version: "1.0.0" }));
		await ctx.manager.addMarketplace(marketplaceDir);
		await ctx.manager.installPlugin("widget", "cfg-market");

		// The user has selected features, disabled the plugin, and set settings under the current key.
		const lockPath = path.join(ctx.tmpDir, "omp-plugins.lock.json");
		const lock = await Bun.file(lockPath).json();
		lock.plugins.Widget.enabledFeatures = ["alpha"];
		lock.plugins.Widget.enabled = false;
		lock.settings = { Widget: { theme: "dark" } };
		fs.writeFileSync(lockPath, JSON.stringify(lock));

		// Force reinstall with only the manifest name casing changed.
		fs.writeFileSync(sourcePackage, JSON.stringify({ name: "widget", version: "1.0.0" }));
		await ctx.manager.installPlugin("widget", "cfg-market", { force: true });

		const updated = await Bun.file(lockPath).json();
		expect(updated.plugins.Widget).toBeUndefined();
		expect(updated.plugins.widget.enabledFeatures).toEqual(["alpha"]);
		expect(updated.plugins.widget.enabled).toBe(false);
		expect(updated.settings.Widget).toBeUndefined();
		expect(updated.settings.widget).toEqual({ theme: "dark" });
	});

	it("installPlugin rejects package names that escape node_modules", async () => {
		const marketplaceDir = path.join(ctx.tmpDir, "bad-package-marketplace");
		const pluginDir = path.join(marketplaceDir, "plugins", "bad-package");
		fs.mkdirSync(path.join(marketplaceDir, ".claude-plugin"), { recursive: true });
		fs.mkdirSync(pluginDir, { recursive: true });
		await Bun.write(
			path.join(marketplaceDir, ".claude-plugin", "marketplace.json"),
			`${JSON.stringify(
				{
					name: "bad-package-marketplace",
					owner: { name: "Test Author" },
					plugins: [{ name: "bad-package", source: "./plugins/bad-package", version: "1.0.0" }],
				},
				null,
				2,
			)}\n`,
		);
		await Bun.write(path.join(pluginDir, "package.json"), `${JSON.stringify({ name: "../outside" })}\n`);
		await Bun.write(path.join(ctx.tmpDir, "outside"), "sentinel\n");

		await ctx.manager.addMarketplace(marketplaceDir);
		await expect(ctx.manager.installPlugin("bad-package", "bad-package-marketplace")).rejects.toThrow(
			/Invalid marketplace plugin package name/,
		);

		expect(await Bun.file(path.join(ctx.tmpDir, "outside")).text()).toBe("sentinel\n");
		expect(fs.existsSync(path.join(ctx.tmpDir, "node_modules"))).toBe(false);
		const installed = await ctx.manager.listInstalledPlugins();
		expect(installed).toHaveLength(0);
	});

	it("installPlugin exposes marketplace package to the runtime loader", async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-home-"));
		try {
			const pluginsDir = path.join(tmpHome, ".omp", "plugins");
			const manager = new MarketplaceManager({
				marketplacesRegistryPath: path.join(tmpHome, ".omp", "marketplaces.json"),
				installedRegistryPath: path.join(pluginsDir, "installed_plugins.json"),
				marketplacesCacheDir: path.join(pluginsDir, "cache", "marketplaces"),
				pluginsCacheDir: path.join(pluginsDir, "cache", "plugins"),
			});

			await manager.addMarketplace(FIXTURE_DIR);
			await manager.installPlugin("hello-plugin", "test-marketplace");

			const enabled = await getEnabledPlugins(ctx.tmpDir, { home: tmpHome });
			expect(enabled.map(plugin => plugin.name)).toEqual(["hello-plugin"]);
			expect(enabled[0].path).toBe(path.join(pluginsDir, "node_modules", "hello-plugin"));
		} finally {
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it("hides legacy marketplace entries that pre-date the scope field", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

		const registryPath = path.join(ctx.tmpDir, "installed_plugins.json");
		const registry = (await Bun.file(registryPath).json()) as {
			version: number;
			plugins: Record<string, Array<Record<string, unknown>>>;
		};
		for (const entries of Object.values(registry.plugins)) {
			for (const entry of entries) {
				delete entry.scope;
			}
		}
		await Bun.write(registryPath, `${JSON.stringify(registry, null, 2)}\n`);

		const spies = mockPluginManagerPaths(ctx.tmpDir);
		try {
			const manager = new PluginManager(ctx.tmpDir);
			const plugins = await manager.list();
			const checks = await manager.doctor();

			expect(plugins.map(plugin => plugin.name)).toEqual([]);
			expect(checks.filter(check => check.name.includes("hello-plugin"))).toEqual([]);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("installPlugin keeps same-name local runtime links visible", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

		const localPlugin = path.join(ctx.tmpDir, "local-dev-plugin");
		await Bun.write(
			path.join(localPlugin, "package.json"),
			`${JSON.stringify({
				name: "hello-plugin",
				version: "9.9.9",
				omp: { tools: "tools" },
			})}\n`,
		);
		fs.mkdirSync(path.join(localPlugin, "tools"), { recursive: true });
		const linkPath = path.join(ctx.tmpDir, "node_modules", "hello-plugin");
		fs.rmSync(linkPath, { recursive: true, force: true });
		fs.symlinkSync(localPlugin, linkPath, "dir");

		const spies = mockPluginManagerPaths(ctx.tmpDir);
		try {
			const manager = new PluginManager(ctx.tmpDir);
			const plugins = await manager.list();
			const checks = await manager.doctor();

			expect(plugins.map(plugin => `${plugin.name}@${plugin.version}`)).toEqual(["hello-plugin@9.9.9"]);
			expect(checks).toContainEqual({
				name: "plugin:hello-plugin",
				status: "ok",
				message: "v9.9.9",
			});
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("installPlugin keeps marketplace packages out of OMP extension roots", async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-home-"));
		try {
			const pluginsDir = path.join(tmpHome, ".omp", "plugins");
			const manager = new MarketplaceManager({
				marketplacesRegistryPath: path.join(tmpHome, ".omp", "marketplaces.json"),
				installedRegistryPath: path.join(pluginsDir, "installed_plugins.json"),
				marketplacesCacheDir: path.join(pluginsDir, "cache", "marketplaces"),
				pluginsCacheDir: path.join(pluginsDir, "cache", "plugins"),
			});

			await manager.addMarketplace(FIXTURE_DIR);
			await manager.installPlugin("hello-plugin", "test-marketplace");

			const roots = await listOmpExtensionRoots({
				cwd: tmpHome,
				home: tmpHome,
				repoRoot: null,
				extensionRoots: { explicit: [], configured: [], configuredLevel: "user", mode: "merge" },
			});
			expect(roots.map(root => root.name)).toEqual([]);
		} finally {
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it("installPlugin with scope:project exposes the marketplace package to the runtime loader", async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-home-"));
		const projectAnchor = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-project-"));
		try {
			const userPluginsDir = path.join(tmpHome, ".omp", "plugins");
			const projectPluginsDir = path.join(projectAnchor, ".omp", "plugins");
			fs.mkdirSync(projectPluginsDir, { recursive: true });
			const manager = new MarketplaceManager({
				marketplacesRegistryPath: path.join(tmpHome, ".omp", "marketplaces.json"),
				installedRegistryPath: path.join(userPluginsDir, "installed_plugins.json"),
				projectInstalledRegistryPath: path.join(projectPluginsDir, "installed_plugins.json"),
				marketplacesCacheDir: path.join(userPluginsDir, "cache", "marketplaces"),
				pluginsCacheDir: path.join(userPluginsDir, "cache", "plugins"),
			});

			await manager.addMarketplace(FIXTURE_DIR);
			await manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

			// Project-scope install must surface via the runtime loader when cwd is inside the anchor.
			const enabled = await getEnabledPlugins(projectAnchor, { home: tmpHome });
			expect(enabled.map(plugin => plugin.name)).toEqual(["hello-plugin"]);
			expect(enabled[0].path).toBe(path.join(projectPluginsDir, "node_modules", "hello-plugin"));

			// The runtime symlink and lockfile must live under the project plugins root.
			const projectLink = path.join(projectPluginsDir, "node_modules", "hello-plugin");
			expect(fs.realpathSync(projectLink)).toBe(
				fs.realpathSync(path.join(userPluginsDir, "cache", "plugins", "test-marketplace___hello-plugin___1.0.0")),
			);
			const projectLock = await Bun.file(path.join(projectPluginsDir, "omp-plugins.lock.json")).json();
			expect(projectLock.plugins["hello-plugin"]).toEqual({
				version: "1.0.0",
				enabledFeatures: null,
				enabled: true,
			});

			// User-scope tree stays untouched.
			expect(fs.existsSync(path.join(userPluginsDir, "node_modules", "hello-plugin"))).toBe(false);
			expect(fs.existsSync(path.join(userPluginsDir, "omp-plugins.lock.json"))).toBe(false);
		} finally {
			fs.rmSync(tmpHome, { recursive: true, force: true });
			fs.rmSync(projectAnchor, { recursive: true, force: true });
		}
	});

	it("installPlugin embeds config-only marketplace LSP metadata", async () => {
		const marketplaceDir = path.join(ctx.tmpDir, "config-only-marketplace");
		const pluginDir = path.join(marketplaceDir, "plugins", "csharp-lsp");
		await fs.promises.mkdir(pluginDir, { recursive: true });
		await Bun.write(path.join(pluginDir, "README.md"), "config-only C# LSP plugin\n");
		await fs.promises.mkdir(path.join(marketplaceDir, ".claude-plugin"), { recursive: true });
		await Bun.write(
			path.join(marketplaceDir, ".claude-plugin", "marketplace.json"),
			`${JSON.stringify(
				{
					name: "config-only-marketplace",
					owner: { name: "Test Author" },
					plugins: [
						{
							name: "csharp-lsp",
							source: "./plugins/csharp-lsp",
							version: "1.0.0",
							lspServers: {
								"csharp-ls": {
									command: "csharp-ls",
									extensionToLanguage: { ".cs": "csharp" },
								},
							},
						},
					],
				},
				null,
				2,
			)}\n`,
		);

		await ctx.manager.addMarketplace(marketplaceDir);
		const instEntry = await ctx.manager.installPlugin("csharp-lsp", "config-only-marketplace");

		const lspConfig = await Bun.file(path.join(instEntry.installPath, ".lsp.json")).json();
		expect(lspConfig).toEqual({
			servers: {
				"csharp-ls": {
					command: "csharp-ls",
					extensionToLanguage: { ".cs": "csharp" },
				},
			},
		});

		const spies = mockPluginManagerPaths(ctx.tmpDir);
		try {
			const manager = new PluginManager(ctx.tmpDir);
			const plugins = await manager.list();
			const checks = await manager.doctor();

			expect(plugins.map(plugin => plugin.name)).toEqual([]);
			expect(checks.filter(check => check.name.includes("csharp-lsp"))).toEqual([]);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("installPlugin embeds config-only marketplace DAP metadata", async () => {
		const marketplaceDir = path.join(ctx.tmpDir, "config-only-dap-marketplace");
		const pluginDir = path.join(marketplaceDir, "plugins", "ruby-dap");
		await fs.promises.mkdir(pluginDir, { recursive: true });
		await Bun.write(path.join(pluginDir, "README.md"), "config-only Ruby DAP plugin\n");
		await fs.promises.mkdir(path.join(marketplaceDir, ".claude-plugin"), { recursive: true });
		await Bun.write(
			path.join(marketplaceDir, ".claude-plugin", "marketplace.json"),
			`${JSON.stringify(
				{
					name: "config-only-dap-marketplace",
					owner: { name: "Test Author" },
					plugins: [
						{
							name: "ruby-dap",
							source: "./plugins/ruby-dap",
							version: "1.0.0",
							dapAdapters: {
								"ruby-debug": {
									command: "ruby-debug-adapter",
									fileTypes: [".rb"],
								},
							},
						},
					],
				},
				null,
				2,
			)}\n`,
		);

		await ctx.manager.addMarketplace(marketplaceDir);
		const instEntry = await ctx.manager.installPlugin("ruby-dap", "config-only-dap-marketplace");

		const dapConfig = await Bun.file(path.join(instEntry.installPath, ".dap.json")).json();
		expect(dapConfig).toEqual({
			adapters: {
				"ruby-debug": {
					command: "ruby-debug-adapter",
					fileTypes: [".rb"],
				},
			},
		});
	});

	it("installPlugin preserves YAML extension when embedding DAP metadata files", async () => {
		const marketplaceDir = path.join(ctx.tmpDir, "yaml-dap-marketplace");
		const pluginDir = path.join(marketplaceDir, "plugins", "ruby-dap-yaml");
		await fs.promises.mkdir(pluginDir, { recursive: true });
		await Bun.write(
			path.join(pluginDir, "dap.yaml"),
			["adapters:", "  ruby-debug:", "    command: ruby-debug-adapter", "    fileTypes:", "      - .rb", ""].join(
				"\n",
			),
		);
		await fs.promises.mkdir(path.join(marketplaceDir, ".claude-plugin"), { recursive: true });
		await Bun.write(
			path.join(marketplaceDir, ".claude-plugin", "marketplace.json"),
			`${JSON.stringify(
				{
					name: "yaml-dap-marketplace",
					owner: { name: "Test Author" },
					plugins: [
						{
							name: "ruby-dap-yaml",
							source: "./plugins/ruby-dap-yaml",
							version: "1.0.0",
							dapAdapters: "dap.yaml",
						},
					],
				},
				null,
				2,
			)}\n`,
		);

		await ctx.manager.addMarketplace(marketplaceDir);
		const instEntry = await ctx.manager.installPlugin("ruby-dap-yaml", "yaml-dap-marketplace");

		expect(fs.existsSync(path.join(instEntry.installPath, ".dap.yaml"))).toBe(true);
		expect(fs.existsSync(path.join(instEntry.installPath, ".dap.json"))).toBe(false);
		expect(await Bun.file(path.join(instEntry.installPath, ".dap.yaml")).text()).toContain("ruby-debug-adapter");
	});

	it("installPlugin with scope:project → persisted in project registry, isolated from user", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		const instEntry = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", {
			scope: "project",
		});
		expect(instEntry.scope).toBe("project");
		expect(fs.existsSync(instEntry.installPath)).toBe(true);

		// Persisted to the project registry with project scope — and absent from the user registry.
		const projectReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "project", "installed_plugins.json"));
		expect(projectReg.plugins["hello-plugin@test-marketplace"]?.[0].scope).toBe("project");
		const userReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "installed_plugins.json"));
		expect(userReg.plugins["hello-plugin@test-marketplace"]).toBeUndefined();
	});

	it("installPlugin already installed → throws without force", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
		await expect(ctx.manager.installPlugin("hello-plugin", "test-marketplace")).rejects.toThrow(/already installed/);
	});

	it("validateInstallPlugin checks preconditions without mutating registries", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await expect(
			ctx.manager.validateInstallPlugin("hello-plugin", "test-marketplace", { scope: "project" }),
		).resolves.toBeUndefined();

		const projectReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "project_installed_plugins.json"));
		expect(projectReg.plugins["hello-plugin@test-marketplace"]).toBeUndefined();

		await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
		await expect(ctx.manager.validateInstallPlugin("hello-plugin", "test-marketplace")).rejects.toThrow(
			/already installed/,
		);
		await expect(
			ctx.manager.validateInstallPlugin("hello-plugin", "test-marketplace", { force: true }),
		).resolves.toBeUndefined();
	});

	it("validateInstallPlugin rejects embedded config paths outside the plugin directory", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		const registry = await readMarketplacesRegistry(path.join(ctx.tmpDir, "marketplaces.json"));
		const catalogPath = registry.marketplaces[0]?.catalogPath;
		if (!catalogPath) throw new Error("test marketplace catalog path is missing");
		const catalog = (await Bun.file(catalogPath).json()) as { plugins: Array<Record<string, unknown>> };
		catalog.plugins[0].lspServers = "../outside.json";
		await Bun.write(catalogPath, JSON.stringify(catalog));

		await expect(ctx.manager.validateInstallPlugin("hello-plugin", "test-marketplace")).rejects.toThrow(
			/lspServers path escapes the plugin directory/,
		);
	});

	it("installPlugin with force:true → replaces existing", async () => {
		const marketplace = path.join(ctx.tmpDir, "force-market");
		await fsp.cp(FIXTURE_DIR, marketplace, { recursive: true });
		await ctx.manager.addMarketplace(marketplace);
		const first = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
		await ctx.manager.setPluginEnabled("hello-plugin@test-marketplace", false);
		const extension = path.join("extensions", "index.ts");
		const originalSource = await Bun.file(path.join(first.installPath, extension)).text();
		const replacementSource = "export default function () {};\n";
		await Bun.write(path.join(marketplace, "plugins", "hello-plugin", extension), replacementSource);
		const second = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", {
			force: true,
		});

		expect(second.installPath).not.toBe(first.installPath);
		const link = path.join(ctx.tmpDir, "node_modules", "hello-plugin");
		expect(await fsp.realpath(link)).toBe(await fsp.realpath(second.installPath));
		expect(await Bun.file(path.join(link, extension)).text()).toBe(replacementSource);

		const runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(runtimeConfig.plugins["hello-plugin"].enabled).toBe(false);

		const installed = await ctx.manager.listInstalledPlugins();
		expect(installed).toEqual([{ id: "hello-plugin@test-marketplace", scope: "user", entries: [second] }]);
		await expect(Bun.file(path.join(first.installPath, extension)).text()).resolves.toBe(originalSource);
	});

	it("preserves runtime settings written while a forced reinstall copies the plugin", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
		const source = path.join(FIXTURE_DIR, "plugins", "hello-plugin");
		const lockPath = path.join(ctx.tmpDir, "omp-plugins.lock.json");
		const copy = fsp.cp;
		let wroteDuringCopy = false;
		const hook = spyOn(fsp, "cp").mockImplementation(async (from, to, options) => {
			await copy(from, to, options);
			if (from !== source || wroteDuringCopy) return;
			const config = await Bun.file(lockPath).json();
			config.plugins["hello-plugin"].enabled = false;
			config.plugins["hello-plugin"].enabledFeatures = ["late-feature"];
			config.settings["hello-plugin"] = { theme: "late-theme" };
			await writePluginRuntimeConfig(lockPath, config);
			wroteDuringCopy = true;
		});
		try {
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { force: true });
		} finally {
			hook.mockRestore();
		}
		expect(wroteDuringCopy).toBe(true);
		expect(await Bun.file(lockPath).json()).toEqual({
			plugins: { "hello-plugin": { version: "1.0.0", enabled: false, enabledFeatures: ["late-feature"] } },
			settings: { "hello-plugin": { theme: "late-theme" } },
		});
	});

	it("moves a reinstalled user plugin to the end of the installed list", async () => {
		const secondMarketplace = buildNamedMarketplace(path.join(ctx.tmpDir, "second"), "second-market", "second");
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.addMarketplace(secondMarketplace);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		const second = await ctx.manager.installPlugin("second", "second-market", { scope: "user" });
		expect((await ctx.manager.listInstalledPlugins()).map(plugin => plugin.id)).toEqual([
			"hello-plugin@test-marketplace",
			"second@second-market",
		]);

		const replacement = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", {
			scope: "user",
			force: true,
		});

		expect(await ctx.manager.listInstalledPlugins()).toEqual([
			{ id: "second@second-market", scope: "user", entries: [second] },
			{ id: "hello-plugin@test-marketplace", scope: "user", entries: [replacement] },
		]);
	});

	it("installPlugin with nonexistent marketplace → clear error", async () => {
		await expect(ctx.manager.installPlugin("hello-plugin", "no-such-market")).rejects.toThrow(
			/Marketplace "no-such-market" not found/,
		);
	});

	it("installPlugin with nonexistent plugin in catalog → clear error", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await expect(ctx.manager.installPlugin("ghost-plugin", "test-marketplace")).rejects.toThrow(
			/Plugin "ghost-plugin" not found in marketplace "test-marketplace"/,
		);
	});

	// ── Uninstall ──────────────────────────────────────────────────────────

	it("uninstallPlugin → cache removed + deregistered", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		const instEntry = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

		await ctx.manager.uninstallPlugin("hello-plugin@test-marketplace");

		expect(fs.existsSync(instEntry.installPath)).toBe(false);
		expect(fs.existsSync(path.join(ctx.tmpDir, "node_modules", "hello-plugin"))).toBe(false);

		const runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(runtimeConfig.plugins["hello-plugin"]).toBeUndefined();

		const installed = await ctx.manager.listInstalledPlugins();
		expect(installed).toHaveLength(0);
	});

	it("keeps unrelated runtime settings written after uninstall removes its link", async () => {
		const secondMarketplace = buildNamedMarketplace(path.join(ctx.tmpDir, "second"), "second-market", "second");
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.addMarketplace(secondMarketplace);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
		const second = await ctx.manager.installPlugin("second", "second-market");
		const target = path.join(ctx.tmpDir, "node_modules", "hello-plugin");
		const lockPath = path.join(ctx.tmpDir, "omp-plugins.lock.json");
		const before = await Bun.file(lockPath).json();
		before.settings["hello-plugin"] = { owned: true };
		await writePluginRuntimeConfig(lockPath, before);

		const rm = fsp.rm;
		let wroteAfterRemoval = false;
		const hook = spyOn(fsp, "rm").mockImplementation(async (file, options) => {
			await rm(file, options);
			if (file !== target || wroteAfterRemoval) return;
			const config = await Bun.file(lockPath).json();
			config.plugins.second.enabledFeatures = ["late-feature"];
			config.settings.second = { theme: "late-theme" };
			await writePluginRuntimeConfig(lockPath, config);
			wroteAfterRemoval = true;
		});
		try {
			await ctx.manager.uninstallPlugin("hello-plugin@test-marketplace");
		} finally {
			hook.mockRestore();
		}

		expect(wroteAfterRemoval).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
		expect(await ctx.manager.listInstalledPlugins()).toEqual([
			{ id: "second@second-market", scope: "user", entries: [second] },
		]);
		expect(await Bun.file(lockPath).json()).toEqual({
			plugins: { second: { version: "1.0.0", enabled: true, enabledFeatures: ["late-feature"] } },
			settings: { second: { theme: "late-theme" } },
		});
	});

	it("uninstallPlugin nonexistent → throws", async () => {
		await expect(ctx.manager.uninstallPlugin("ghost-plugin@nowhere")).rejects.toThrow(/not installed/);
	});

	it("uninstallPlugin with invalid ID format → throws clear error", async () => {
		await expect(ctx.manager.uninstallPlugin("no-at-sign")).rejects.toThrow(/Invalid plugin ID format/);
	});

	// ── setPluginEnabled ───────────────────────────────────────────────────

	it("setPluginEnabled → persisted in registry", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

		await ctx.manager.setPluginEnabled("hello-plugin@test-marketplace", false);

		const installed = await ctx.manager.listInstalledPlugins();
		expect(installed[0].entries[0].enabled).toBe(false);
		let runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(runtimeConfig.plugins["hello-plugin"].enabled).toBe(false);

		await ctx.manager.setPluginEnabled("hello-plugin@test-marketplace", true);
		const updated = await ctx.manager.listInstalledPlugins();
		runtimeConfig = await Bun.file(path.join(ctx.tmpDir, "omp-plugins.lock.json")).json();
		expect(runtimeConfig.plugins["hello-plugin"].enabled).toBe(true);
		expect(updated[0].entries[0].enabled).toBe(true);
	});

	it("setPluginEnabled on nonexistent plugin → throws", async () => {
		await expect(ctx.manager.setPluginEnabled("ghost@nowhere", true)).rejects.toThrow(/not installed/);
	});

	// ── version fallback ───────────────────────────────────────────────────

	it("installPlugin falls back to plugin.json version when catalog version is missing", async () => {
		// Write a catalog without a version field on the plugin
		await ctx.manager.addMarketplace(FIXTURE_DIR);

		// Mutate the cached catalog to remove version
		const list = await ctx.manager.listMarketplaces();
		const catalogPath = list[0].catalogPath;
		const content = await Bun.file(catalogPath).text();
		const catalog = JSON.parse(content) as {
			plugins: Array<Record<string, unknown>>;
		};
		catalog.plugins[0] = { ...catalog.plugins[0] };
		delete catalog.plugins[0].version;
		await Bun.write(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

		const instEntry = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
		// No catalog version, but fixture's .claude-plugin/plugin.json has version "1.0.0"
		expect(instEntry.version).toBe("1.0.0");
	});
	// ── Scope feature ────────────────────────────────────────────────────────

	it("installPlugin scope:project when no projectInstalledRegistryPath → throws", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mgr-noproj-"));
		try {
			const noProjectManager = new MarketplaceManager({
				marketplacesRegistryPath: path.join(tmp, "marketplaces.json"),
				installedRegistryPath: path.join(tmp, "installed_plugins.json"),
				marketplacesCacheDir: path.join(tmp, "cache", "marketplaces"),
				pluginsCacheDir: path.join(tmp, "cache", "plugins"),
			});
			await noProjectManager.addMarketplace(FIXTURE_DIR);
			await expect(
				noProjectManager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" }),
			).rejects.toThrow(/project directory/);
		} finally {
			removeSyncWithRetries(tmp);
		}
	});

	it("rejects a malformed current project index without publishing a cache copy", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		const previous = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
		const indexPath = path.join(ctx.tmpDir, "project_registries.json");
		await Bun.write(indexPath, "{");

		const [attempt] = await Promise.allSettled([
			ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project", force: true }),
		]);
		const projectRoot = path.join(ctx.tmpDir, "project");
		const registry = await readInstalledPluginsRegistry(path.join(projectRoot, "installed_plugins.json"));
		expect(registry.plugins["hello-plugin@test-marketplace"]).toEqual([previous]);
		expect(await fsp.realpath(path.join(projectRoot, "node_modules", "hello-plugin"))).toBe(
			await fsp.realpath(previous.installPath),
		);
		expect({
			outcome: attempt.status,
			identifiesIndex: attempt.status === "rejected" && String(attempt.reason).includes(indexPath),
			cacheEntries: (await fsp.readdir(path.dirname(previous.installPath))).sort(),
		}).toEqual({ outcome: "rejected", identifiesIndex: true, cacheEntries: [path.basename(previous.installPath)] });
	});

	it("plugin in both scopes, no scope arg → uninstall/setPluginEnabled/upgrade all throw disambiguation", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

		// Each mutating op refuses an ambiguous (both-scope) target before touching any state,
		// so the three assertions share one setup without interfering.
		await expect(ctx.manager.uninstallPlugin("hello-plugin@test-marketplace")).rejects.toThrow(
			/both user and project scope/,
		);
		await expect(ctx.manager.setPluginEnabled("hello-plugin@test-marketplace", false)).rejects.toThrow(
			/both user and project scope/,
		);
		await expect(ctx.manager.upgradePlugin("hello-plugin@test-marketplace")).rejects.toThrow(
			/both user and project scope/,
		);
	});

	it("uninstallPlugin dryRun preserves ambiguity checks and both scoped entries", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

		await expect(
			ctx.manager.uninstallPlugin("hello-plugin@test-marketplace", undefined, { dryRun: true }),
		).rejects.toThrow(/both user and project scope/);
		await ctx.manager.uninstallPlugin("hello-plugin@test-marketplace", "user", { dryRun: true });

		const userReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "installed_plugins.json"));
		const projectReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "project", "installed_plugins.json"));
		expect(userReg.plugins["hello-plugin@test-marketplace"]).toBeDefined();
		expect(projectReg.plugins["hello-plugin@test-marketplace"]).toBeDefined();
	});

	it("uninstallPlugin dryRun rejects a scope where the plugin is not installed", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

		await expect(
			ctx.manager.uninstallPlugin("hello-plugin@test-marketplace", "user", { dryRun: true }),
		).rejects.toThrow(/not installed in user scope/);

		const projectReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "project", "installed_plugins.json"));
		expect(projectReg.plugins["hello-plugin@test-marketplace"]).toBeDefined();
	});

	it("uninstallPlugin scope:user removes only user entry, keeps project entry", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

		await ctx.manager.uninstallPlugin("hello-plugin@test-marketplace", "user");

		const userReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "installed_plugins.json"));
		expect(userReg.plugins["hello-plugin@test-marketplace"]).toBeUndefined();

		const projectReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "project", "installed_plugins.json"));
		expect(projectReg.plugins["hello-plugin@test-marketplace"]).toBeDefined();
		expect(projectReg.plugins["hello-plugin@test-marketplace"]![0].scope).toBe("project");
	});

	it("uninstallPlugin does not delete cache dir when other scope still references it", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		const projectEntry = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
		const userReg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "installed_plugins.json"));
		expect(userReg.plugins["hello-plugin@test-marketplace"]?.[0].installPath).toBe(projectEntry.installPath);

		await ctx.manager.uninstallPlugin("hello-plugin@test-marketplace", "user");

		// Cache must still exist — project scope still references it.
		expect(fs.existsSync(projectEntry.installPath)).toBe(true);
	});

	it("user-scope uninstall outside the project keeps the cache dir a project install links to", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		const projectEntry = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

		await createOutsideProjectManager(ctx.tmpDir).uninstallPlugin("hello-plugin@test-marketplace", "user");
		expect(fs.existsSync(projectEntry.installPath)).toBe(true);

		// Once the project drops it too, nothing references the cache dir and it is collected.
		await ctx.manager.uninstallPlugin("hello-plugin@test-marketplace", "project");
		expect(fs.existsSync(projectEntry.installPath)).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"keeps a retired copy addressed only by an indexed runtime lock link",
		async () => {
			await ctx.manager.addMarketplace(FIXTURE_DIR);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
			const installed = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
			const projectRoot = path.join(ctx.tmpDir, "project");
			const registryPath = path.join(projectRoot, "installed_plugins.json");
			const emptyRegistry = JSON.stringify({ version: 2, plugins: {} });
			await Bun.write(registryPath, emptyRegistry);
			const linkPath = path.join(projectRoot, "node_modules", "hello-plugin");
			const cacheAlias = path.join(ctx.tmpDir, "cache-alias");
			await fsp.symlink(path.dirname(installed.installPath), cacheAlias, "dir");
			const alias = path.join(cacheAlias, path.basename(installed.installPath));
			await fsp.unlink(linkPath);
			await fsp.symlink(alias, linkPath, "dir");
			expect(await fsp.realpath(linkPath)).toBe(await fsp.realpath(installed.installPath));

			await createOutsideProjectManager(ctx.tmpDir).uninstallPlugin("hello-plugin@test-marketplace", "user");

			expect(await Bun.file(registryPath).text()).toBe(emptyRegistry);
			expect(await fsp.readlink(linkPath)).toBe(alias);
			expect(await Bun.file(path.join(linkPath, "package.json")).json()).toMatchObject({ name: "hello-plugin" });
		},
	);

	it("keeps a retired copy when an indexed project's registry is malformed", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		const installed = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
		const projectRoot = path.join(ctx.tmpDir, "project");
		const registryPath = path.join(projectRoot, "installed_plugins.json");
		await Bun.write(registryPath, "{");
		await fsp.rm(path.join(projectRoot, "omp-plugins.lock.json"));

		await createOutsideProjectManager(ctx.tmpDir).uninstallPlugin("hello-plugin@test-marketplace", "user");

		expect(await Bun.file(registryPath).text()).toBe("{");
		expect(await Bun.file(path.join(installed.installPath, "package.json")).json()).toMatchObject({
			name: "hello-plugin",
		});
	});

	it("listInstalledPlugins marks user entry as shadowed when project entry exists for same ID", async () => {
		await ctx.manager.addMarketplace(FIXTURE_DIR);
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
		await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

		const installed = await ctx.manager.listInstalledPlugins();
		const userSummary = installed.find(p => p.id === "hello-plugin@test-marketplace" && p.scope === "user");
		expect(userSummary).toBeDefined();
		expect(userSummary!.shadowedBy).toBe("project");
	});

	// ── auto-update ──────────────────────────────────────────────────────────

	describe("auto-update", () => {
		// Writable per-test copy of the shared fixture: these tests mutate plugin manifests.
		let mktDir: string;
		beforeEach(() => {
			mktDir = path.join(ctx.tmpDir, "mkt");
			fs.cpSync(FIXTURE_DIR, mktDir, { recursive: true });
		});

		// Read catalogPath from the (single) registered marketplace.
		async function getCatalogPath(): Promise<string> {
			const list = await ctx.manager.listMarketplaces();
			return list[0].catalogPath;
		}

		// Set (or remove, when undefined) the `version` field of a JSON file.
		async function setJsonVersion(file: string, version: string | undefined): Promise<void> {
			const json = (await Bun.file(file).json()) as Record<string, unknown>;
			if (version === undefined) delete json.version;
			else json.version = version;
			await Bun.write(file, `${JSON.stringify(json, null, 2)}\n`);
		}

		// Overwrite (or remove) the version field on the first plugin entry in the cached catalog.
		async function setCatalogEntryVersion(version: string | undefined): Promise<void> {
			const catalogPath = await getCatalogPath();
			const catalog = (await Bun.file(catalogPath).json()) as { plugins: Array<Record<string, unknown>> };
			if (version === undefined) delete catalog.plugins[0].version;
			else catalog.plugins[0].version = version;
			await Bun.write(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
		}

		// Overwrite (or remove) the version in the marketplace's hello-plugin/.claude-plugin/plugin.json.
		async function setPluginJsonVersion(version: string | undefined): Promise<void> {
			await setJsonVersion(path.join(mktDir, "plugins", "hello-plugin", ".claude-plugin", "plugin.json"), version);
		}

		async function leavePublishedUpgradeBeforeRegistry() {
			await ctx.manager.addMarketplace(mktDir);
			const previous = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
			const source = path.join(mktDir, "plugins", "hello-plugin");
			await setPluginJsonVersion("2.0.0");
			await setJsonVersion(path.join(source, "package.json"), "2.0.0");
			const cacheDir = path.dirname(previous.installPath);
			const canonical = await cachePlugin(source, cacheDir, "test-marketplace", "hello-plugin", "2.0.0");
			const published = await cachePlugin(source, cacheDir, "test-marketplace", "hello-plugin", "2.0.0");
			expect(published.startsWith(`${canonical}@`)).toBe(true);
			const link = path.join(ctx.tmpDir, "node_modules", "hello-plugin");
			await fsp.rm(link, { recursive: true });
			await fsp.symlink(published, link, process.platform === "win32" ? "junction" : "dir");
			const lockPath = path.join(ctx.tmpDir, "omp-plugins.lock.json");
			const config = await Bun.file(lockPath).json();
			config.plugins["hello-plugin"].version = "2.0.0";
			await writePluginRuntimeConfig(lockPath, config);
			const registry = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "installed_plugins.json"));
			expect(registry.plugins["hello-plugin@test-marketplace"]).toEqual([previous]);
			expect(previous.version).toBe("1.0.0");
			expect(await fsp.realpath(link)).toBe(await fsp.realpath(published));
			expect(await Bun.file(path.join(link, "package.json")).json()).toMatchObject({ version: "2.0.0" });
			return { link, lockPath };
		}

		// Directly patch updatedAt in the marketplaces registry file.
		function setMarketplaceUpdatedAt(iso: string): void {
			const regPath = path.join(ctx.tmpDir, "marketplaces.json");
			const reg = JSON.parse(fs.readFileSync(regPath, "utf-8")) as {
				version: number;
				marketplaces: Array<{ updatedAt: string }>;
			};
			reg.marketplaces[0].updatedAt = iso;
			fs.writeFileSync(regPath, JSON.stringify(reg, null, 2));
		}

		it("checkForUpdates reports a plugin.json version bump when the catalog entry has no version", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await setCatalogEntryVersion(undefined);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
			await setPluginJsonVersion("2.0.0");

			const updates = await ctx.manager.checkForUpdates();

			expect(updates).toEqual([
				{ pluginId: "hello-plugin@test-marketplace", scope: "user", from: "1.0.0", to: "2.0.0" },
			]);
		});

		it("plugin.json version overrides the catalog entry version for install and update checks", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await setCatalogEntryVersion("9.9.9");

			const entry = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

			expect(entry.version).toBe("1.0.0");
			expect(await ctx.manager.checkForUpdates()).toEqual([]);
		});

		it("checkForUpdates falls back to the catalog entry version when plugin.json has none", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await setPluginJsonVersion(undefined);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
			await setCatalogEntryVersion("2.0.0");

			const updates = await ctx.manager.checkForUpdates();

			expect(updates).toEqual([
				{ pluginId: "hello-plugin@test-marketplace", scope: "user", from: "1.0.0", to: "2.0.0" },
			]);
		});

		it("checkForUpdates returns empty when up to date", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
			// Catalog and installed version are both 1.0.0 — nothing to report.

			const updates = await ctx.manager.checkForUpdates();
			expect(updates).toEqual([]);
		});

		it("checkForUpdates skips plugins whose catalog side declares no version", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

			await setCatalogEntryVersion(undefined);
			await setPluginJsonVersion(undefined);
			await setJsonVersion(path.join(mktDir, "plugins", "hello-plugin", "package.json"), undefined);

			const updates = await ctx.manager.checkForUpdates();
			expect(updates).toEqual([]);
		});

		it("checkForUpdates handles missing catalog gracefully", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

			// Delete the cached catalog file; checkForUpdates must skip rather than throw.
			const catalogPath = await getCatalogPath();
			fs.unlinkSync(catalogPath);

			const updates = await ctx.manager.checkForUpdates();
			expect(updates).toEqual([]);
		});

		it("upgradePlugin updates the installed version", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
			await setPluginJsonVersion("2.0.0");

			const entry = await ctx.manager.upgradePlugin("hello-plugin@test-marketplace");
			expect(entry.version).toBe("2.0.0");

			// Confirm the registry reflects the new version.
			const installed = await ctx.manager.listInstalledPlugins();
			expect(installed).toHaveLength(1);
			expect(installed[0].entries[0].version).toBe("2.0.0");
		});

		it("upgradePlugin names the new version in the registry before it removes the old version's files", async () => {
			await ctx.manager.addMarketplace(mktDir);
			const first = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
			await setPluginJsonVersion("2.0.0");
			// A running session that reads the registry while the old directory goes must still find the plugin.
			const registeredAtRemoval: string[][] = [];
			const rm = fsp.rm;
			const rmSpy = spyOn(fsp, "rm").mockImplementation(async (target, options) => {
				if (target === first.installPath) {
					const reg = await readInstalledPluginsRegistry(path.join(ctx.tmpDir, "installed_plugins.json"));
					registeredAtRemoval.push(
						(reg.plugins["hello-plugin@test-marketplace"] ?? []).map(entry => entry.version),
					);
				}
				return rm(target, options);
			});
			try {
				await ctx.manager.upgradePlugin("hello-plugin@test-marketplace");
			} finally {
				rmSpy.mockRestore();
			}

			expect(registeredAtRemoval).toEqual([["2.0.0"]]);
			expect(fs.existsSync(first.installPath)).toBe(false);
		});

		it.each([false, true])(
			"honors a contained local runtime link during cache retirement (points to retired copy: %s)",
			async protectsRetired => {
				await ctx.manager.addMarketplace(mktDir);
				const previous = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
				const localName = "~local";
				const localPath = path.join(ctx.tmpDir, "local-plugin");
				const target = protectsRetired ? previous.installPath : localPath;
				if (!protectsRetired) {
					await Bun.write(
						path.join(localPath, "package.json"),
						JSON.stringify({ name: localName, version: "1.0.0", omp: {} }),
					);
				}
				const link = path.join(ctx.tmpDir, "node_modules", localName);
				await fsp.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
				const lockPath = path.join(ctx.tmpDir, "omp-plugins.lock.json");
				const config = await Bun.file(lockPath).json();
				const linkedState = { version: "1.0.0", enabledFeatures: null, enabled: true };
				config.plugins[localName] = linkedState;
				await writePluginRuntimeConfig(lockPath, config);
				const linkedDirectory = await fsp.realpath(link);
				await setPluginJsonVersion("2.0.0");

				const upgraded = await ctx.manager.upgradePlugin("hello-plugin@test-marketplace");

				expect(upgraded.version).toBe("2.0.0");
				expect((await Bun.file(lockPath).json()).plugins[localName]).toEqual(linkedState);
				expect(fs.existsSync(previous.installPath)).toBe(protectsRetired);
				expect(await fsp.realpath(link)).toBe(linkedDirectory);
			},
		);

		it("keeps an upgrade committed when removing its retired cache directory is denied", async () => {
			await ctx.manager.addMarketplace(mktDir);
			const previous = await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
			await setPluginJsonVersion("2.0.0");
			const clearCount = ctx.clearCount();
			const rm = fsp.rm;
			let denied = false;
			const hook = spyOn(fsp, "rm").mockImplementation(async (target, options) => {
				if (target === previous.installPath && !denied) {
					denied = true;
					throw Object.assign(new Error("retired cache removal denied"), { code: "EACCES" });
				}
				await rm(target, options);
			});
			const [attempt] = await Promise.allSettled([
				ctx.manager.upgradePlugin("hello-plugin@test-marketplace").finally(() => hook.mockRestore()),
			]);

			expect(denied).toBe(true);
			expect(fs.existsSync(previous.installPath)).toBe(true);
			const [registered] = (await ctx.manager.listInstalledPlugins())[0].entries;
			expect(registered.version).toBe("2.0.0");
			const link = path.join(ctx.tmpDir, "node_modules", "hello-plugin");
			expect(await fsp.realpath(link)).toBe(await fsp.realpath(registered.installPath));
			expect({
				outcome: attempt.status,
				returned: attempt.status === "fulfilled" ? attempt.value : undefined,
				invalidations: ctx.clearCount() - clearCount,
			}).toEqual({ outcome: "fulfilled", returned: registered, invalidations: 1 });
		});

		it("retries an interrupted upgrade when the catalog now selects a different version", async () => {
			const { link, lockPath } = await leavePublishedUpgradeBeforeRegistry();
			await setPluginJsonVersion("3.0.0");
			await setJsonVersion(path.join(mktDir, "plugins", "hello-plugin", "package.json"), "3.0.0");
			const replacement = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { force: true });
			expect(replacement.version).toBe("3.0.0");
			expect((await ctx.manager.listInstalledPlugins())[0].entries).toEqual([replacement]);
			expect(await fsp.realpath(link)).toBe(await fsp.realpath(replacement.installPath));
			expect(await Bun.file(path.join(link, "package.json")).json()).toMatchObject({ version: "3.0.0" });
			expect((await Bun.file(lockPath).json()).plugins["hello-plugin"].version).toBe("3.0.0");
		});

		it("uninstalls the runtime key left by an interrupted upgrade before its registry switch", async () => {
			const { link, lockPath } = await leavePublishedUpgradeBeforeRegistry();
			await ctx.manager.uninstallPlugin("hello-plugin@test-marketplace");
			expect(await ctx.manager.listInstalledPlugins()).toEqual([]);
			expect((await Bun.file(lockPath).json()).plugins).toEqual({});
			expect(await fsp.readdir(path.dirname(link))).not.toContain(path.basename(link));
		});

		it("upgradePlugin rejects invalid plugin ID", async () => {
			await expect(ctx.manager.upgradePlugin("no-at-sign")).rejects.toThrow(/Invalid plugin ID/);
		});

		it("upgradePlugin preserves the scope of the existing install", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
			await setPluginJsonVersion("2.0.0");

			const entry = await ctx.manager.upgradePlugin("hello-plugin@test-marketplace");
			expect(entry.scope).toBe("project");
			expect(entry.version).toBe("2.0.0");
		});

		it("user-scope upgrade outside the project keeps the old cache dir a project install links to", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
			const projectEntry = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", {
				scope: "project",
			});
			await setPluginJsonVersion("2.0.0");

			const upgraded = await createOutsideProjectManager(ctx.tmpDir).upgradePlugin(
				"hello-plugin@test-marketplace",
				"user",
			);

			expect(upgraded.installPath).not.toBe(projectEntry.installPath);
			expect(fs.existsSync(projectEntry.installPath)).toBe(true);
		});

		it("upgradeAllPlugins upgrades outdated plugins and returns results", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace");

			// Inject a second plugin that has no catalog entry — checkForUpdates will skip it,
			// proving upgradeAllPlugins only acts on genuinely outdated plugins.
			const instRegPath = path.join(ctx.tmpDir, "installed_plugins.json");
			const reg = JSON.parse(fs.readFileSync(instRegPath, "utf-8")) as {
				version: number;
				plugins: Record<string, unknown[]>;
			};
			const now = new Date().toISOString();
			reg.plugins["phantom-plugin@test-marketplace"] = [
				{ scope: "user", installPath: "/nonexistent", version: "1.0.0", installedAt: now, lastUpdated: now },
			];
			fs.writeFileSync(instRegPath, JSON.stringify(reg, null, 2));

			// Only hello-plugin gets a version bump.
			await setPluginJsonVersion("2.0.0");

			const results = await ctx.manager.upgradeAllPlugins();

			expect(results).toHaveLength(1);
			expect(results[0]).toEqual({
				pluginId: "hello-plugin@test-marketplace",
				scope: "user",
				from: "1.0.0",
				to: "2.0.0",
			});
		});

		it("upgradeAllPlugins returns empty array when all plugins are up to date", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace");
			// No catalog modification — installed and catalog both at 1.0.0.

			const results = await ctx.manager.upgradeAllPlugins();
			expect(results).toEqual([]);
		});

		it("reaps abandoned clone checkouts but leaves active clones and marketplace caches intact", async () => {
			const cacheDir = path.join(ctx.tmpDir, "cache", "marketplaces");
			const abandoned = path.join(cacheDir, `.tmp-clone-${Date.now() - 31 * 60 * 1000}`);
			const active = path.join(cacheDir, `.tmp-clone-${Date.now()}-inflight`);
			const marketplace = path.join(cacheDir, "test-marketplace");
			for (const dir of [abandoned, active, marketplace]) {
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(path.join(dir, "catalog"), "preserve if active");
			}

			await ctx.manager.refreshStaleMarketplaces();

			expect(fs.existsSync(abandoned)).toBe(false);
			expect(fs.readFileSync(path.join(active, "catalog"), "utf8")).toBe("preserve if active");
			expect(fs.readFileSync(path.join(marketplace, "catalog"), "utf8")).toBe("preserve if active");
		});

		it("refreshStaleMarketplaces skips fresh marketplaces", async () => {
			await ctx.manager.addMarketplace(mktDir);
			// updatedAt is just now — not past the 24-hour threshold.
			await setCatalogEntryVersion("2.0.0");

			await ctx.manager.refreshStaleMarketplaces();

			// Catalog should remain at 2.0.0 — the marketplace was not re-fetched.
			const catalogPath = await getCatalogPath();
			const content = await Bun.file(catalogPath).text();
			const catalog = JSON.parse(content) as { plugins: Array<{ version?: string }> };
			expect(catalog.plugins[0].version).toBe("2.0.0");
		});

		it("refreshStaleMarketplaces re-fetches stale marketplaces", async () => {
			await ctx.manager.addMarketplace(mktDir);
			// Tamper with catalog to simulate drift from the real source.
			await setCatalogEntryVersion("2.0.0");

			// Force updatedAt to 25 hours ago — past the 24-hour staleness threshold.
			const staleDate = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
			setMarketplaceUpdatedAt(staleDate);

			await ctx.manager.refreshStaleMarketplaces();

			// updateMarketplace re-fetches from mktDir which has version 1.0.0.
			const catalogPath = await getCatalogPath();
			const content = await Bun.file(catalogPath).text();
			const catalog = JSON.parse(content) as { plugins: Array<{ version?: string }> };
			expect(catalog.plugins[0].version).toBe("1.0.0");
		});

		it("upgradePluginAcrossScopes upgrades in all scopes, returns both entries", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });
			await setPluginJsonVersion("2.0.0");

			const entries = await ctx.manager.upgradePluginAcrossScopes("hello-plugin@test-marketplace");

			expect(entries).toHaveLength(2);
			const scopes = entries.map(e => e.scope).sort();
			expect(scopes).toEqual(["project", "user"]);
			for (const entry of entries) {
				expect(entry.version).toBe("2.0.0");
			}
		});

		it("same-version upgrade across scopes returns the final live entries in scope order", async () => {
			await ctx.manager.addMarketplace(mktDir);
			await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "user" });
			const previous = await ctx.manager.installPlugin("hello-plugin", "test-marketplace", { scope: "project" });

			const entries = await ctx.manager.upgradePluginAcrossScopes("hello-plugin@test-marketplace");
			expect(entries.map(entry => entry.scope)).toEqual(["project", "user"]);
			expect(entries[0].installPath).toBe(entries[1].installPath);
			expect(entries[0].installPath).not.toBe(previous.installPath);
			for (const entry of entries) {
				const root = entry.scope === "project" ? path.join(ctx.tmpDir, "project") : ctx.tmpDir;
				const registry = await readInstalledPluginsRegistry(path.join(root, "installed_plugins.json"));
				expect(registry.plugins["hello-plugin@test-marketplace"]).toEqual([entry]);
				expect(await fsp.realpath(path.join(root, "node_modules", "hello-plugin"))).toBe(
					await fsp.realpath(entry.installPath),
				);
			}
		});
	});
});
