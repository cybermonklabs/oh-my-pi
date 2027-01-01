/**
 * A cache that the fork's earlier interrupted-reinstall fix wrote (release 1): the first copy of a
 * version is a directory at the version path, each same-version reinstall publishes a sibling copy
 * `<path>@XXXXXX` (six letters or digits, from mkdtemp), and the registry `installPath` and runtime
 * link of the scope that reinstalled name that copy. The fixture is what release 1's own manager wrote:
 * test/fixtures/marketplace-release-1-cache.gen.ts drove it and recorded the result.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { discoverExtensionPaths, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import {
	getProjectRegistriesIndexPath,
	MarketplaceManager,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as piUtils from "@oh-my-pi/pi-utils";
import fixture from "../fixtures/marketplace-release-1-cache.json";

const PLUGIN = fixture.plugin;
const MARKETPLACE = fixture.marketplace;
const PLUGIN_ID = `${PLUGIN}@${MARKETPLACE}`;
const VERSION = fixture.version;
const NEXT_VERSION = "2.0.0";
const COMMAND = "marketplace-regression-hello";
const KEY = `${MARKETPLACE}___${PLUGIN}___${VERSION}`;
/** Release 1 published each copy before this test ran; a day and more ago is past any grace period. */
const PUBLISHED_AT = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

type Scenario = (typeof fixture.scenarios)[number];

function put(file: string, content: string | object): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

function exists(file: string): boolean {
	return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function scenario(name: string): Scenario {
	const found = fixture.scenarios.find(entry => entry.name === name);
	if (!found) throw new Error(`No release 1 fixture scenario ${name}`);
	return found;
}

describe("a marketplace cache that release 1 wrote", () => {
	let root: string;
	let home: string;
	let project: string;
	let other: string;
	let cacheDir: string;
	let userRegistry: string;
	let projectRegistry: string;
	let sourcePlugin: string;
	let options: ConstructorParameters<typeof MarketplaceManager>[0];

	beforeEach(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-release-1-cache-")));
		home = path.join(root, "home");
		project = path.join(root, "project");
		other = path.join(root, "other");
		fs.mkdirSync(path.join(other, ".omp"), { recursive: true });
		const pluginsDir = path.join(home, ".omp", "plugins");
		cacheDir = path.join(pluginsDir, "cache", "plugins");
		userRegistry = path.join(pluginsDir, "installed_plugins.json");
		projectRegistry = path.join(project, ".omp", "plugins", "installed_plugins.json");
		const source = path.join(root, "marketplace");
		sourcePlugin = path.join(source, "plugins", PLUGIN);
		put(path.join(source, ".claude-plugin", "marketplace.json"), {
			name: MARKETPLACE,
			owner: { name: "Test Author" },
			plugins: [{ name: PLUGIN, source: `./plugins/${PLUGIN}`, version: VERSION }],
		});
		setSourceVersion(VERSION);
		put(
			path.join(sourcePlugin, "extension.ts"),
			`export default pi => pi.registerCommand(${JSON.stringify(COMMAND)}, { handler: async () => {} });\n`,
		);
		options = {
			marketplacesRegistryPath: path.join(pluginsDir, "marketplaces.json"),
			installedRegistryPath: userRegistry,
			marketplacesCacheDir: path.join(pluginsDir, "cache", "marketplaces"),
			pluginsCacheDir: cacheDir,
		};
		await new MarketplaceManager(options).addMarketplace(source);
	});

	afterEach(() => {
		piUtils.removeSyncWithRetries(root);
	});

	function setSourceVersion(version: string): void {
		put(path.join(sourcePlugin, ".claude-plugin", "plugin.json"), { name: PLUGIN, version });
		put(path.join(sourcePlugin, "package.json"), { name: PLUGIN, version, omp: { extensions: ["./extension.ts"] } });
	}

	/** Write the recorded release 1 state under this test's root. */
	function restore(name: string): void {
		const spell = (text: string) => text.split("<root>").join(root);
		for (const entry of scenario(name).entries) {
			const file = path.join(root, entry.path);
			if (entry.type === "dir") fs.mkdirSync(file, { recursive: true });
			else if (entry.type === "file") put(file, spell(entry.content ?? ""));
			else fs.symlinkSync(spell(entry.target ?? ""), file, "dir");
		}
		for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
			if (entry.isDirectory()) fs.utimesSync(path.join(cacheDir, entry.name), PUBLISHED_AT, PUBLISHED_AT);
		}
	}

	/** Each published copy of this version in the cache, by name. */
	function copies(version = VERSION): string[] {
		const key = `${MARKETPLACE}___${PLUGIN}___${version}`;
		return fs
			.readdirSync(cacheDir, { withFileTypes: true })
			.filter(entry => entry.isDirectory() && (entry.name === key || entry.name.startsWith(`${key}@`)))
			.map(entry => entry.name)
			.sort();
	}

	async function installPaths(registry: string): Promise<string[]> {
		return ((await readInstalledPluginsRegistry(registry)).plugins[PLUGIN_ID] ?? []).map(entry => entry.installPath);
	}

	/** Load extensions as a new session started in `at` does, with no plugin state cached. */
	async function loadCommands(at: string): Promise<{ commands: string[]; errors: unknown[] }> {
		clearClaudePluginRootsCache();
		const enabled = await getEnabledPlugins(at, { home });
		const paths = await discoverExtensionPaths(enabled.flatMap(resolvePluginExtensionPaths), at, undefined, {
			ambient: false,
		});
		const { extensions, errors } = await loadExtensions(paths, at);
		return { commands: extensions.flatMap(extension => [...extension.commands.keys()]), errors };
	}

	const loads = { commands: [COMMAND], errors: [] };
	const userManager = () => new MarketplaceManager(options);
	const projectManager = () => new MarketplaceManager({ ...options, projectInstalledRegistryPath: projectRegistry });

	it("records the layout release 1 wrote: registries and links name an @ copy beside the version directory", async () => {
		restore("user-and-project-reinstalled");
		const user = await installPaths(userRegistry);
		const inProject = await installPaths(projectRegistry);
		expect(fs.lstatSync(path.join(cacheDir, KEY)).isDirectory()).toBe(true);
		expect(user).toHaveLength(1);
		// Release 1 moved every registered scope of the version to the copy the last reinstall published.
		expect(inProject).toEqual(user);
		expect(path.basename(user[0] ?? "")).toMatch(new RegExp(`^${KEY}@[a-zA-Z0-9]{6}$`));
		expect(fs.lstatSync(user[0] ?? "").isDirectory()).toBe(true);
		// The copies the earlier reinstalls published stay beside it.
		expect(copies()).toHaveLength(4);
		expect({ user: await loadCommands(other), project: await loadCommands(project) }).toEqual({
			user: loads,
			project: loads,
		});
	});

	it("reinstalls the same version and keeps the copy release 1 last loaded", async () => {
		restore("user-reinstalled");
		const [previous] = await installPaths(userRegistry);

		const reinstalled = await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
		const afterReinstall = {
			installPath: reinstalled.installPath,
			versionPathIsLink: fs.lstatSync(reinstalled.installPath).isSymbolicLink(),
			previousKept: exists(previous),
			loads: await loadCommands(other),
		};
		await userManager().checkPluginCache("fix");

		expect({ afterReinstall, previousKeptAfterRepair: exists(previous), loads: await loadCommands(other) }).toEqual({
			afterReinstall: {
				installPath: path.join(cacheDir, KEY),
				// Release 1's plain directory stays the version path; the current-copy record names the new copy.
				versionPathIsLink: false,
				previousKept: true,
				loads,
			},
			previousKeptAfterRepair: true,
			loads,
		});
	});

	it("keeps the copy of a project missing from the index through another scope's reinstall and repair", async () => {
		restore("user-and-project-reinstalled");
		const [projectCopy] = await installPaths(projectRegistry);
		const projectLink = path.join(project, ".omp", "plugins", "node_modules", PLUGIN);
		expect(fs.realpathSync(projectLink)).toBe(projectCopy);
		// The project moved or was never indexed: nothing run elsewhere can read its registry.
		put(getProjectRegistriesIndexPath(userRegistry), { version: 1, registries: [] });

		await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
		await userManager().checkPluginCache("fix");

		// The user install also loads in the project, so the project's own copy and link are checked directly.
		expect({
			projectCopy: exists(projectCopy),
			projectLinkResolves: fs.existsSync(projectLink),
			project: await loadCommands(project),
			user: await loadCommands(other),
		}).toEqual({ projectCopy: true, projectLinkResolves: true, project: loads, user: loads });
	});

	it("repairs without removing a copy any scope loads", async () => {
		restore("user-and-project-reinstalled");
		const before = copies();

		const missing = await projectManager().checkPluginCache("fix");

		expect({
			missing,
			named: [...(await installPaths(userRegistry)), ...(await installPaths(projectRegistry))].every(exists),
			user: await loadCommands(other),
			project: await loadCommands(project),
		}).toEqual({ missing: [], named: true, user: loads, project: loads });
		expect(copies()).toEqual(before);
	});

	it("disables and enables the plugin in each scope", async () => {
		restore("user-and-project-reinstalled");
		const manager = projectManager();
		await manager.setPluginEnabled(PLUGIN_ID, false, "user");
		await manager.setPluginEnabled(PLUGIN_ID, false, "project");
		const disabled = { user: await loadCommands(other), project: await loadCommands(project) };
		await manager.setPluginEnabled(PLUGIN_ID, true, "user");
		await manager.setPluginEnabled(PLUGIN_ID, true, "project");

		expect({ disabled, user: await loadCommands(other), project: await loadCommands(project) }).toEqual({
			disabled: { user: { commands: [], errors: [] }, project: { commands: [], errors: [] } },
			user: loads,
			project: loads,
		});
	});

	it("uninstalls from the project and keeps the user install loading", async () => {
		restore("user-and-project-reinstalled");
		const [userCopy] = await installPaths(userRegistry);

		await projectManager().uninstallPlugin(PLUGIN_ID, "project");

		expect({
			project: await installPaths(projectRegistry),
			userCopy: exists(userCopy),
			user: await loadCommands(other),
		}).toEqual({ project: [], userCopy: true, user: loads });
	});

	// Release 1's copies stay when the last known scope lets go: a project this omp cannot see (moved, or
	// never indexed) may still load one. Only this omp's own copies (`@_` and five hex digits) are reclaimed.
	// The cost is disk space.
	it("uninstalls from every scope and keeps release 1's copies of the version", async () => {
		restore("user-and-project-reinstalled");
		const releaseOneCopies = copies();
		expect(releaseOneCopies.length).toBeGreaterThan(0);
		const manager = projectManager();

		await manager.uninstallPlugin(PLUGIN_ID, "project");
		await manager.uninstallPlugin(PLUGIN_ID, "user");

		expect({
			user: await installPaths(userRegistry),
			project: await installPaths(projectRegistry),
			copies: copies(),
			loads: await loadCommands(project),
		}).toEqual({ user: [], project: [], copies: releaseOneCopies, loads: { commands: [], errors: [] } });
	});

	// As on uninstall, release 1's copies of the old version stay, at the cost of disk space.
	it("upgrades both scopes and keeps release 1's copies of the old version", async () => {
		restore("user-and-project-reinstalled");
		const releaseOneCopies = copies();
		expect(releaseOneCopies.length).toBeGreaterThan(0);
		setSourceVersion(NEXT_VERSION);
		const marketplace = path.join(root, "marketplace", ".claude-plugin", "marketplace.json");
		put(marketplace, {
			name: MARKETPLACE,
			owner: { name: "Test Author" },
			plugins: [{ name: PLUGIN, source: `./plugins/${PLUGIN}`, version: NEXT_VERSION }],
		});
		const manager = projectManager();
		await manager.updateMarketplace(MARKETPLACE);

		const upgraded = await manager.upgradePluginAcrossScopes(PLUGIN_ID);

		expect({
			versions: upgraded.map(entry => entry.version),
			user: await installPaths(userRegistry),
			project: await installPaths(projectRegistry),
			oldCopies: copies(),
			userLoads: await loadCommands(other),
			projectLoads: await loadCommands(project),
		}).toEqual({
			versions: [NEXT_VERSION, NEXT_VERSION],
			user: [path.join(cacheDir, `${MARKETPLACE}___${PLUGIN}___${NEXT_VERSION}`)],
			project: [path.join(cacheDir, `${MARKETPLACE}___${PLUGIN}___${NEXT_VERSION}`)],
			oldCopies: releaseOneCopies,
			userLoads: loads,
			projectLoads: loads,
		});
	});
});
