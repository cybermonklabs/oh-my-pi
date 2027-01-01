/**
 * Review controls for a cache that the fork's release 1 wrote (the layout and fixture are described in
 * release-1-cache-takeover.test.ts): a copy an older omp published stays wherever a scope may still load
 * it, whatever its suffix and age; converting release 1's plain version directory never leaves a scope
 * without the plugin; and every cache name release 1 accepted installs, reinstalls and uninstalls.
 *
 * Cache format, as cache-store.ts documents it: a key is `<marketplace>___<plugin>___<version>`; a copy
 * this omp publishes is the key, `@_` and five lowercase hex digits; a copy an older omp published is the
 * key, `@` and six letters or digits. Paths here are built from that format, not from the code under test.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearClaudePluginRootsCache, listClaudePluginRoots } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { discoverExtensionPaths, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import {
	getProjectRegistriesIndexPath,
	MarketplaceManager,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as piUtils from "@oh-my-pi/pi-utils";
import fixture from "../fixtures/marketplace-release-1-cache.json";
import { currentCopyRecordPath, resolvePluginDirectory } from "../../src/extensibility/plugins/marketplace/cache";

/** Age every copy in `dir` past the day a replaced or retired copy is kept. */
function expireGrace(dir: string): void {
	const longAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
	for (const name of fs.readdirSync(dir))
		if (name.includes("@_")) fs.utimesSync(path.join(dir, name), longAgo, longAgo);
}

const PLUGIN = fixture.plugin;
const MARKETPLACE = fixture.marketplace;
const PLUGIN_ID = `${PLUGIN}@${MARKETPLACE}`;
const VERSION = fixture.version;
const NEXT_VERSION = "2.0.0";
const COMMAND = "marketplace-regression-hello";
const RELOADED_COMMAND = "marketplace-regression-reloaded";
const KEY = `${MARKETPLACE}___${PLUGIN}___${VERSION}`;
/** Release 1 published each copy before this test ran; a day and more ago is past any grace period. */
const PUBLISHED_AT = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
/** Suffixes release 1's mkdtemp can produce: one that looks like six hex digits and one that does not. */
const RELEASE_1_SUFFIXES = ["a123bc", "Abc12D"] as const;
const OWN_COPY_RE = /^@_[0-9a-f]{5}$/;

type Scenario = (typeof fixture.scenarios)[number];
type Loaded = { commands: string[]; errors: unknown[] };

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

function extensionSource(command: string): string {
	return `export default pi => pi.registerCommand(${JSON.stringify(command)}, { handler: async () => {} });\n`;
}

/** Load extensions as a new session started in `at` does, with no plugin state cached. */
async function loadCommands(at: string, home: string): Promise<Loaded> {
	clearClaudePluginRootsCache();
	const enabled = await getEnabledPlugins(at, { home });
	const paths = await discoverExtensionPaths(enabled.flatMap(resolvePluginExtensionPaths), at, undefined, {
		ambient: false,
	});
	const { extensions, errors } = await loadExtensions(paths, at);
	return { commands: extensions.flatMap(extension => [...extension.commands.keys()]), errors };
}

const loads: Loaded = { commands: [COMMAND], errors: [] };
const nothing: Loaded = { commands: [], errors: [] };

describe("a marketplace cache that release 1 wrote, under review", () => {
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
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-release-1-review-")));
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
		put(path.join(sourcePlugin, "extension.ts"), extensionSource(COMMAND));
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

	async function publishNextVersion(manager: MarketplaceManager): Promise<void> {
		setSourceVersion(NEXT_VERSION);
		put(path.join(root, "marketplace", ".claude-plugin", "marketplace.json"), {
			name: MARKETPLACE,
			owner: { name: "Test Author" },
			plugins: [{ name: PLUGIN, source: `./plugins/${PLUGIN}`, version: NEXT_VERSION }],
		});
		await manager.updateMarketplace(MARKETPLACE);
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

	async function installPaths(registry: string): Promise<string[]> {
		return ((await readInstalledPluginsRegistry(registry)).plugins[PLUGIN_ID] ?? []).map(entry => entry.installPath);
	}

	const runtimeLink = (registry: string) => path.join(path.dirname(registry), "node_modules", PLUGIN);
	const userManager = () => new MarketplaceManager(options);
	const projectManager = () => new MarketplaceManager({ ...options, projectInstalledRegistryPath: projectRegistry });
	const unindex = () => put(getProjectRegistriesIndexPath(userRegistry), { version: 1, registries: [] });

	/** Rename the copy both fixture scopes name to `<key>@<suffix>`, and point both scopes at it. */
	function oldCopyWithSuffix(projectCopy: string, suffix: string): string {
		const copy = path.join(cacheDir, `${KEY}@${suffix}`);
		fs.renameSync(projectCopy, copy);
		for (const registry of [userRegistry, projectRegistry]) {
			const contents = fs.readFileSync(registry, "utf8");
			expect(contents).toContain(projectCopy);
			fs.writeFileSync(registry, contents.replaceAll(projectCopy, copy));
			const link = runtimeLink(registry);
			fs.unlinkSync(link);
			fs.symlinkSync(copy, link, "dir");
		}
		return copy;
	}

	/**
	 * A project release 1 installed in, then moved: nothing indexes it, and its registry and runtime link
	 * name a copy `<key>@<suffix>` of its own, published days ago.
	 */
	function movedProject(suffix: string): { at: string; copy: string; link: string } {
		restore("user-and-project-reinstalled");
		const fixtureCopy = fs.realpathSync(runtimeLink(projectRegistry));
		const copy = path.join(cacheDir, `${KEY}@${suffix}`);
		fs.cpSync(fixtureCopy, copy, { recursive: true });
		fs.utimesSync(copy, PUBLISHED_AT, PUBLISHED_AT);
		const at = path.join(root, "moved");
		const registry = path.join(at, ".omp", "plugins", "installed_plugins.json");
		put(registry, fs.readFileSync(projectRegistry, "utf8").replaceAll(fixtureCopy, copy));
		put(
			path.join(path.dirname(registry), "omp-plugins.lock.json"),
			fs.readFileSync(path.join(path.dirname(projectRegistry), "omp-plugins.lock.json"), "utf8"),
		);
		const link = runtimeLink(registry);
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(copy, link, "dir");
		return { at, copy, link };
	}

	// The reviewer's controls, as given: a release 1 copy that a project names survives another scope's
	// reinstall and uninstall.
	it.each(RELEASE_1_SUFFIXES)("review control: unindexed release-1 project survives reinstall (%s)", async suffix => {
		restore("user-and-project-reinstalled");
		const [originalCopy] = await installPaths(projectRegistry);
		const copy = oldCopyWithSuffix(originalCopy, suffix);
		const link = runtimeLink(projectRegistry);
		expect(fs.realpathSync(link)).toBe(copy);
		unindex();
		await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
		expect([exists(copy), fs.existsSync(link)]).toEqual([true, true]);
	});

	it.each([true, false])("review control: release-1 project survives user uninstall (indexed=%s)", async indexed => {
		restore("user-and-project-reinstalled");
		const [copy] = await installPaths(projectRegistry);
		const link = runtimeLink(projectRegistry);
		expect(fs.realpathSync(link)).toBe(copy);
		if (!indexed) unindex();
		await userManager().uninstallPlugin(PLUGIN_ID, "user");
		expect([exists(copy), fs.existsSync(link)]).toEqual([true, true]);
	});

	// Each operation runs after a same-version user reinstall, which puts the user scope on the version
	// path, so every repair after it treats the version as registered.
	const operations: Record<string, (manager: MarketplaceManager) => Promise<unknown>> = {
		"user reinstall": manager => manager.installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" }),
		"user uninstall": manager => manager.uninstallPlugin(PLUGIN_ID, "user"),
		"user upgrade": async manager => {
			await publishNextVersion(manager);
			return manager.upgradePlugin(PLUGIN_ID, "user");
		},
		"doctor --fix": manager => manager.checkPluginCache("fix"),
		"disable and enable": async manager => {
			await manager.setPluginEnabled(PLUGIN_ID, false, "user");
			await manager.setPluginEnabled(PLUGIN_ID, true, "user");
		},
	};
	const suffixOperations = RELEASE_1_SUFFIXES.flatMap(suffix =>
		Object.keys(operations).map(operation => [suffix, operation] as const),
	);

	it.each(suffixOperations)(
		"keeps the @%s copy only an unindexed project names through %s",
		async (suffix, operation) => {
			restore("user-and-project-reinstalled");
			const [originalCopy] = await installPaths(projectRegistry);
			const copy = oldCopyWithSuffix(originalCopy, suffix);
			const link = runtimeLink(projectRegistry);
			unindex();

			await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
			await operations[operation](userManager());
			await userManager().checkPluginCache("fix");

			expect({
				copy: exists(copy),
				linkResolves: fs.existsSync(link),
				registry: await installPaths(projectRegistry),
				project: await loadCommands(project, home),
			}).toEqual({ copy: true, linkResolves: true, registry: [copy], project: loads });
		},
	);

	// A stopped release 1 reinstall in the project switched its runtime link to a new copy before it saved
	// its registry, which still names the copy before it. Only the runtime link names the new copy.
	const runtimeAheadOperations = ["user reinstall", "doctor --fix", "user uninstall"] as const;
	it.each(RELEASE_1_SUFFIXES.flatMap(suffix => runtimeAheadOperations.map(operation => [suffix, operation] as const)))(
		"keeps the @%s copy an indexed project's runtime link names ahead of its registry through %s",
		async (suffix, operation) => {
			restore("user-and-project-reinstalled");
			const [registered] = await installPaths(projectRegistry);
			const copy = path.join(cacheDir, `${KEY}@${suffix}`);
			fs.cpSync(registered, copy, { recursive: true });
			fs.utimesSync(copy, PUBLISHED_AT, PUBLISHED_AT);
			const link = runtimeLink(projectRegistry);
			fs.unlinkSync(link);
			fs.symlinkSync(copy, link, "dir");

			await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
			await operations[operation](userManager());
			await userManager().checkPluginCache("fix");

			expect({
				copy: exists(copy),
				linkResolves: fs.existsSync(link),
				project: await loadCommands(project, home),
			}).toEqual({ copy: true, linkResolves: true, project: loads });
		},
	);

	// A reinstall stopped before its registry write can leave an indexed project's runtime link naming one of
	// this omp's copies directly. That copy stays however long
	// ago it was replaced, while the link names it.
	it.each(["doctor --fix", "user uninstall"] as const)(
		"keeps this omp's copy an indexed project's runtime link names, a day after it was replaced, through %s",
		async operation => {
			restore("user-and-project-reinstalled");
			await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
			const copy = await resolvePluginDirectory(path.join(cacheDir, KEY));
			const link = runtimeLink(projectRegistry);
			fs.unlinkSync(link);
			fs.symlinkSync(copy, link, "dir");
			// Two more reinstalls: the copy is neither the current nor the previous one any more.
			for (let reinstall = 0; reinstall < 2; reinstall++) {
				await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
			}
			expect(await resolvePluginDirectory(path.join(cacheDir, KEY))).not.toBe(copy);
			fs.utimesSync(copy, PUBLISHED_AT, PUBLISHED_AT);

			await operations[operation](userManager());
			await userManager().checkPluginCache("fix");

			expect({
				copy: exists(copy),
				linkResolves: fs.existsSync(link),
				project: await loadCommands(project, home),
			}).toEqual({ copy: true, linkResolves: true, project: loads });
		},
	);

	// Both indexed scopes retire the version; a moved project still loads its own release 1 copy.
	const retirements: Record<string, (manager: MarketplaceManager) => Promise<unknown>> = {
		"uninstall from both scopes": async manager => {
			await manager.uninstallPlugin(PLUGIN_ID, "project");
			await manager.uninstallPlugin(PLUGIN_ID, "user");
		},
		"upgrade across both scopes": async manager => {
			await publishNextVersion(manager);
			return manager.upgradePluginAcrossScopes(PLUGIN_ID);
		},
	};
	it.each(
		RELEASE_1_SUFFIXES.flatMap(suffix => Object.keys(retirements).map(retirement => [suffix, retirement] as const)),
	)("keeps a moved project's @%s copy through %s", async (suffix, retirement) => {
		const moved = movedProject(suffix);

		await retirements[retirement](projectManager());
		await userManager().checkPluginCache("fix");

		expect({
			copy: exists(moved.copy),
			linkResolves: fs.existsSync(moved.link),
			moved: await loadCommands(moved.at, home),
		}).toEqual({ copy: true, linkResolves: true, moved: loads });
	});

	/**
	 * Release 1's copy publication, as its cachePlugin made it: a staging directory `.<key>` and six mkdtemp
	 * characters, filled from the source, then renamed to `<key>@<those six characters>`. It took no lease.
	 * `pause` runs once the staging directory is filled and before it is published.
	 */
	async function release1Publication(pause: (staging: string) => Promise<void>): Promise<string> {
		const prefix = path.join(cacheDir, `.${KEY}`);
		const staging = await fsp.mkdtemp(prefix);
		await fsp.cp(sourcePlugin, staging, { recursive: true });
		await pause(staging);
		const copy = `${path.join(cacheDir, KEY)}@${staging.slice(prefix.length)}`;
		await fsp.rename(staging, copy);
		return copy;
	}

	// Release 1 staged each copy as `.<key>XXXXXX` and took no lease, so nothing shows that its install
	// stopped: a directory's modification time does not follow the files written inside it.
	it("keeps release 1's staging directories, new or a day old, so a paused release 1 install still publishes", async () => {
		restore("user-reinstalled");
		const outcomes = [];
		for (const aged of [false, true]) {
			const filled = Promise.withResolvers<string>();
			const resume = Promise.withResolvers<void>();
			const publication = release1Publication(async staging => {
				if (aged) fs.utimesSync(staging, PUBLISHED_AT, PUBLISHED_AT);
				filled.resolve(staging);
				await resume.promise;
			}).then(
				copy => exists(path.join(copy, "package.json")),
				(error: unknown) => String(error),
			);
			const staging = await Promise.race([filled.promise, publication.then(result => Promise.reject(result))]);
			try {
				await userManager().checkPluginCache("fix");
			} finally {
				resume.resolve();
			}
			outcomes.push({ aged, stagingKept: exists(staging), published: await publication });
		}
		expect({ outcomes, user: await loadCommands(other, home) }).toEqual({
			outcomes: [
				{ aged: false, stagingKept: true, published: true },
				{ aged: true, stagingKept: true, published: true },
			],
			user: loads,
		});
	});

	/** The copy a scope loads: one of the two copies a test reinstall chooses between, never neither. */
	function loadsOneCopy(loaded: Loaded): boolean {
		return (
			loaded.errors.length === 0 &&
			(loaded.commands.join() === COMMAND || loaded.commands.join() === RELOADED_COMMAND)
		);
	}

	/**
	 * Run `operation` while the code under test takes its Windows branches (junctions, and no rename over
	 * an existing directory) on this system's real filesystem.
	 */
	async function withWindowsBranches<T>(operation: () => Promise<T>): Promise<T> {
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platform) throw new Error("process.platform has no property descriptor");
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		try {
			return await operation();
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
	}

	/**
	 * Turn what installs of this omp left into what release 1's first install leaves: a plain directory at
	 * the version path holding the copy it names, and nothing else in the cache.
	 */
	function putPlainDirectoryAtVersionPath(): string {
		const key = path.join(cacheDir, KEY);
		if (fs.lstatSync(key).isSymbolicLink()) {
			const copy = fs.realpathSync(key);
			fs.unlinkSync(key);
			fs.renameSync(copy, key);
		}
		for (const name of fs.readdirSync(cacheDir)) {
			if (name !== KEY) fs.rmSync(path.join(cacheDir, name), { recursive: true, force: true });
		}
		expect(fs.lstatSync(key).isDirectory()).toBe(true);
		return key;
	}

	/** The user scope on a plain directory at the version path, as release 1's first install left it. */
	async function userOnPlainDirectory(): Promise<string> {
		await userManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user" });
		return putPlainDirectoryAtVersionPath();
	}

	/** The source of the next reinstall: `replacement.ts` in place of `extension.ts`, with another command. */
	function replaceSourceEntry(): void {
		put(path.join(sourcePlugin, "package.json"), {
			name: PLUGIN,
			version: VERSION,
			omp: { extensions: ["./replacement.ts"] },
		});
		put(path.join(sourcePlugin, "replacement.ts"), extensionSource(RELOADED_COMMAND));
		fs.rmSync(path.join(sourcePlugin, "extension.ts"), { force: true });
	}

	// A discovery reads a plugin's manifest, then resolves and imports the entries it names. A reinstall
	// between those steps must not leave it resolving the old manifest's entries in the new copy.
	it.each(["this omp's layout", "release 1's plain directory"] as const)(
		"loads the copy a discovery read before a same-version reinstall over %s switched it",
		async layout => {
			if (layout === "this omp's layout") await userManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user" });
			else await userOnPlainDirectory();
			expect(await loadCommands(other, home)).toEqual(loads);
			clearClaudePluginRootsCache();
			const read = await getEnabledPlugins(other, { home });
			replaceSourceEntry();
			await userManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user", force: true });
			const paths = await discoverExtensionPaths(read.flatMap(resolvePluginExtensionPaths), other, undefined, {
				ambient: false,
			});
			const { extensions, errors } = await loadExtensions(paths, other);
			expect({
				overlapping: {
					commands: extensions.flatMap(extension => [...extension.commands.keys()]),
					errors: [...errors] as unknown[],
				},
				fresh: await loadCommands(other, home),
			}).toEqual({ overlapping: loads, fresh: { commands: [RELOADED_COMMAND], errors: [] } });
		},
	);

	// The registry's plugin roots are read once and their files later (commands, skills, agents, hooks).
	it("keeps serving the copy a registry plugin root named when it was read, across a same-version reinstall", async () => {
		await userManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user" });
		const rootOf = async () => {
			clearClaudePluginRootsCache();
			const root = (await listClaudePluginRoots(home, other)).roots.find(entry => entry.id === PLUGIN_ID);
			if (!root) throw new Error("The registry lists no root for the plugin");
			return root.path;
		};
		const before = await rootOf();
		replaceSourceEntry();
		await userManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user", force: true });
		const after = await rootOf();
		expect({
			before: [exists(path.join(before, "extension.ts")), exists(path.join(before, "replacement.ts"))],
			after: [exists(path.join(after, "extension.ts")), exists(path.join(after, "replacement.ts"))],
		}).toEqual({ before: [true, false], after: [false, true] });
	});

	// Where no exchanging rename exists (Windows, and elsewhere off Linux), a reinstall beside release 1's
	// plain directory must not hand a project a copy that cleanup deletes once the project leaves the index.
	it.each(["doctor --fix", "user uninstall"] as const)(
		"keeps what a project reinstalled without an exchanging rename loads once the project leaves the index, through %s",
		async operation => {
			restore("user-and-project-reinstalled");
			await withWindowsBranches(() =>
				projectManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "project", force: true }),
			);
			const link = runtimeLink(projectRegistry);
			const named = fs.readlinkSync(link);
			expect(await loadCommands(project, home)).toEqual(loads);
			unindex();
			put(path.join(sourcePlugin, "extension.ts"), extensionSource(RELOADED_COMMAND));
			await userManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user", force: true });
			// A day passes: every copy is past any grace period.
			for (const name of fs.readdirSync(cacheDir)) {
				if (name.startsWith(`${KEY}@`)) fs.utimesSync(path.join(cacheDir, name), PUBLISHED_AT, PUBLISHED_AT);
			}

			if (operation === "user uninstall") await userManager().uninstallPlugin(PLUGIN_ID, "user");
			else await userManager().checkPluginCache("fix");

			const loaded = await loadCommands(project, home);
			expect({
				named: exists(named),
				linkResolves: fs.existsSync(link),
				loaded,
				oneCopy: loadsOneCopy(loaded),
			}).toEqual({
				named: true,
				linkResolves: true,
				loaded: expect.anything(),
				oneCopy: true,
			});
		},
	);

	const WRITE_INTERRUPTION = "test interruption after a write";

	/** Back to the added marketplace alone, its plugin source as the fixture first wrote it. */
	function resetInstalls(): void {
		const userRoot = path.dirname(userRegistry);
		for (const file of [
			cacheDir,
			userRegistry,
			getProjectRegistriesIndexPath(userRegistry),
			path.join(userRoot, "node_modules"),
			path.join(userRoot, "omp-plugins.lock.json"),
			path.dirname(projectRegistry),
		]) {
			piUtils.removeSyncWithRetries(file);
		}
		setSourceVersion(VERSION);
		fs.rmSync(path.join(sourcePlugin, "replacement.ts"), { force: true });
		put(path.join(sourcePlugin, "extension.ts"), extensionSource(COMMAND));
	}

	/**
	 * Run `operation` and stop it right after its `stop`th filesystem write under the cache lock, as a kill
	 * would, leaving everything it wrote. Returns the writes made, or undefined when it finished first.
	 * With "Windows" the code under test takes its Windows branches (see withWindowsBranches).
	 */
	async function runStoppingAfterWrite(
		stop: number,
		platform: "POSIX" | "Windows",
		operation: () => Promise<unknown>,
	): Promise<string[] | undefined> {
		let locked = false;
		const writes: string[] = [];
		const wrote = (write: string, file: unknown) => {
			if (!locked) return;
			writes.push(`${write} ${typeof file === "string" ? path.basename(file) : String(file)}`);
			if (writes.length === stop) throw new Error(WRITE_INTERRUPTION);
		};
		const withFileLock = piUtils.withFileLock;
		const spies: Array<{ mockRestore(): void }> = [
			spyOn(piUtils, "withFileLock").mockImplementation((subject, fn, lockOptions) =>
				withFileLock(
					subject,
					async () => {
						locked = true;
						try {
							return await fn();
						} finally {
							locked = false;
						}
					},
					lockOptions,
				),
			),
		];
		for (const api of new Set([fsp, fs.promises])) {
			const { rename, symlink, unlink, rm, writeFile, utimes, open } = api;
			spies.push(
				spyOn(api, "rename").mockImplementation(async (from, to) => {
					await rename(from, to);
					wrote("rename", to);
				}),
				spyOn(api, "symlink").mockImplementation(async (target, file, type) => {
					await symlink(target, file, type);
					wrote("symlink", file);
				}),
				spyOn(api, "unlink").mockImplementation(async file => {
					await unlink(file);
					wrote("unlink", file);
				}),
				spyOn(api, "rm").mockImplementation(async (file, rmOptions) => {
					await rm(file, rmOptions);
					wrote("rm", file);
				}),
				spyOn(api, "writeFile").mockImplementation(async (file, data, writeOptions) => {
					await writeFile(file, data, writeOptions);
					wrote("writeFile", file);
				}),
				spyOn(api, "utimes").mockImplementation(async (file, atime, mtime) => {
					await utimes(file, atime, mtime);
					wrote("utimes", file);
				}),
				spyOn(api, "open").mockImplementation(async (file, flags, mode) => {
					const handle = await open(file, flags, mode);
					if (typeof flags === "string" && /[wax]/.test(flags)) {
						try {
							wrote("open", file);
						} catch (error) {
							await handle.close();
							throw error;
						}
					}
					return handle;
				}),
			);
		}
		try {
			if (platform === "Windows") await withWindowsBranches(operation);
			else await operation();
			return undefined;
		} catch (error) {
			if (!(error instanceof Error) || error.message !== WRITE_INTERRUPTION) throw error;
			return writes;
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	}

	/** Each starting layout, and the directories a session starts in to load each scope it installs. */
	const reinstallLayouts = {
		"this omp's layout": async () => {
			await userManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user" });
			return [other];
		},
		"release 1's copy": async () => {
			restore("user-reinstalled");
			return [other];
		},
		"release 1's plain directory in both scopes": async () => {
			await projectManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user" });
			await projectManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
			putPlainDirectoryAtVersionPath();
			return [other, project];
		},
	};
	type ReinstallLayout = keyof typeof reinstallLayouts;

	it.each(
		(Object.keys(reinstallLayouts) as ReinstallLayout[]).flatMap(layout =>
			(["POSIX", "Windows"] as const).map(platform => [layout, platform] as const),
		),
	)(
		"keeps every scope loading after each write of a same-version reinstall over %s, with %s link rules",
		async (layout, platform) => {
			const stops: string[] = [];
			const unloadable: unknown[] = [];
			for (let stop = 1; stop < 200; stop++) {
				const scopes = await reinstallLayouts[layout]();
				for (const at of scopes) expect(await loadCommands(at, home)).toEqual(loads);
				put(path.join(sourcePlugin, "extension.ts"), extensionSource(RELOADED_COMMAND));
				const writes = await runStoppingAfterWrite(stop, platform, () =>
					projectManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user", force: true }),
				);
				if (!writes) {
					const finished = [];
					for (const at of scopes) finished.push(await loadCommands(at, home));
					expect({ unloadable, finished }).toEqual({
						unloadable: [],
						finished: scopes.map(() => ({ commands: [RELOADED_COMMAND], errors: [] })),
					});
					expect(stops.length).toBeGreaterThan(3);
					return;
				}
				const stoppedAfter = writes.at(-1) ?? "nothing";
				stops.push(stoppedAfter);
				// A fresh session in each scope, with no repair between the stop and the load.
				for (const at of scopes) {
					const loaded = await loadCommands(at, home);
					if (!loadsOneCopy(loaded)) unloadable.push({ stoppedAfter, at: path.basename(at), loaded });
				}
				resetInstalls();
			}
			throw new Error("The reinstall never finished");
		},
		300_000,
	);

	// The system can refuse to rename over the runtime lock (Windows answers EPERM for a file held open
	// without shared delete access). A stop must never find the lock moved out of the way, as then no
	// scope loads any plugin.
	it.each(["same-version reinstall", "upgrade"] as const)(
		"keeps the runtime lock in place when the system refuses to replace it during a %s",
		async operation => {
			await userManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user" });
			const lock = path.join(path.dirname(userRegistry), "omp-plugins.lock.json");
			expect(await loadCommands(other, home)).toEqual(loads);
			const manager = userManager();
			if (operation === "upgrade") await publishNextVersion(manager);
			const moves: string[] = [];
			let refused = false;
			const spies = [...new Set([fsp, fs.promises])].flatMap(api => {
				const { rename, unlink, rm } = api;
				return [
					spyOn(api, "rename").mockImplementation(async (from, to) => {
						if (to === lock && !refused) {
							refused = true;
							throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {
								code: "EPERM",
							});
						}
						await rename(from, to);
						if (from === lock) moves.push(`rename ${path.basename(String(to))}`);
						if (from === lock) throw new Error("stopped right after moving the runtime lock");
					}),
					spyOn(api, "unlink").mockImplementation(async file => {
						await unlink(file);
						if (file === lock) moves.push("unlink");
					}),
					spyOn(api, "rm").mockImplementation(async (file, rmOptions) => {
						await rm(file, rmOptions);
						if (file === lock) moves.push("rm");
					}),
				];
			});
			try {
				if (operation === "upgrade") await manager.upgradePlugin(PLUGIN_ID, "user").catch(() => {});
				else await manager.installPlugin(PLUGIN, MARKETPLACE, { scope: "user", force: true }).catch(() => {});
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
			const loaded = await loadCommands(other, home);
			expect({ moves, lock: exists(lock), loaded }).toEqual({ moves: [], lock: true, loaded: loads });
		},
	);
});

describe("cache names release 1 accepted", () => {
	const MARKET = "m".repeat(64);
	const NAME = "p".repeat(63);
	const ID = `${NAME}@${MARKET}`;
	const PACKAGE = "long-name-plugin";
	let root: string;
	let home: string;
	let other: string;
	let cacheDir: string;
	let userRegistry: string;
	let lockPath: string;
	let link: string;
	let options: ConstructorParameters<typeof MarketplaceManager>[0];

	/** A version whose key `<marketplace>___<plugin>___<version>` is `length` bytes. */
	const versionFor = (length: number) => "v".padEnd(length - MARKET.length - NAME.length - 6, "0");
	const keyFor = (length: number) => path.join(cacheDir, `${MARKET}___${NAME}___${versionFor(length)}`);

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-cache-names-")));
		home = path.join(root, "home");
		other = path.join(root, "other");
		fs.mkdirSync(path.join(other, ".omp"), { recursive: true });
		const pluginsDir = path.join(home, ".omp", "plugins");
		cacheDir = path.join(pluginsDir, "cache", "plugins");
		userRegistry = path.join(pluginsDir, "installed_plugins.json");
		lockPath = path.join(pluginsDir, "omp-plugins.lock.json");
		link = path.join(pluginsDir, "node_modules", PACKAGE);
		options = {
			marketplacesRegistryPath: path.join(pluginsDir, "marketplaces.json"),
			installedRegistryPath: userRegistry,
			marketplacesCacheDir: path.join(pluginsDir, "cache", "marketplaces"),
			pluginsCacheDir: cacheDir,
		};
	});

	afterEach(() => {
		piUtils.removeSyncWithRetries(root);
	});

	/** The longest file name the filesystem under `dir` accepts, found by trying to make one. */
	function longestName(dir: string): number {
		fs.mkdirSync(dir, { recursive: true });
		let accepted = 1;
		let refused = 4097;
		while (refused - accepted > 1) {
			const length = Math.floor((accepted + refused) / 2);
			const probe = path.join(dir, "n".repeat(length));
			try {
				fs.mkdirSync(probe);
				fs.rmdirSync(probe);
				accepted = length;
			} catch (err) {
				if (!piUtils.hasFsCode(err, "ENAMETOOLONG")) throw err;
				refused = length;
			}
		}
		return accepted;
	}

	async function addMarketplace(length: number): Promise<MarketplaceManager> {
		const version = versionFor(length);
		const source = path.join(root, "marketplace");
		const plugin = path.join(source, "plugins", NAME);
		put(path.join(source, ".claude-plugin", "marketplace.json"), {
			name: MARKET,
			owner: { name: "Test Author" },
			plugins: [{ name: NAME, source: `./plugins/${NAME}`, version }],
		});
		put(path.join(plugin, ".claude-plugin", "plugin.json"), { name: NAME, version });
		put(path.join(plugin, "package.json"), { name: PACKAGE, version, omp: { extensions: ["./extension.ts"] } });
		put(path.join(plugin, "extension.ts"), extensionSource(COMMAND));
		const manager = new MarketplaceManager(options);
		await manager.addMarketplace(source);
		return manager;
	}

	async function state() {
		const registry = await readInstalledPluginsRegistry(userRegistry);
		const lock = fs.existsSync(lockPath) ? await Bun.file(lockPath).json() : { plugins: {} };
		return {
			registered: (registry.plugins[ID] ?? []).map(entry => entry.installPath),
			link: exists(link),
			lock: lock.plugins[PACKAGE],
			loaded: await loadCommands(other, home),
		};
	}

	/** The cache's entries, with the lock file every operation takes left out. */
	const cacheListing = () =>
		fs
			.readdirSync(cacheDir)
			.filter(name => name !== ".marketplace.lock")
			.sort();

	// Whether the temporary directory's file system holds 255-byte names, probed while the module loads so
	// the tests below skip, and report a skip, where it does not.
	const namesHold255Bytes = (() => {
		if (process.platform === "win32") return false;
		const probe = fs.mkdtempSync(path.join(os.tmpdir(), "omp-name-probe-"));
		try {
			return longestName(probe) === 255;
		} finally {
			piUtils.removeSyncWithRetries(probe);
		}
	})();

	it.skipIf(!namesHold255Bytes).each([241, 248])("installs, reinstalls and uninstalls a %i-byte key", async length => {
		const manager = await addMarketplace(length);
		const key = keyFor(length);
		expect(Buffer.byteLength(path.basename(key))).toBe(length);

		const installed = await manager.installPlugin(NAME, MARKET, { scope: "user" });
		const afterInstall = await state();
		const reinstalled = await manager.installPlugin(NAME, MARKET, { force: true, scope: "user" });
		const afterReinstall = await state();
		const copies = fs.readdirSync(cacheDir).filter(name => name.startsWith(`${path.basename(key)}@`));
		await manager.uninstallPlugin(ID, "user");

		expect({ installed: installed.installPath, reinstalled: reinstalled.installPath }).toEqual({
			installed: key,
			reinstalled: key,
		});
		expect(afterInstall).toEqual({ registered: [key], link: true, lock: expect.any(Object), loaded: loads });
		expect(afterReinstall).toEqual({ registered: [key], link: true, lock: expect.any(Object), loaded: loads });
		expect(copies.map(name => name.slice(path.basename(key).length))).toEqual([
			expect.stringMatching(OWN_COPY_RE),
			expect.stringMatching(OWN_COPY_RE),
		]);
		expect(await state()).toEqual({ registered: [], link: false, lock: undefined, loaded: nothing });
		// The copies wait out the day a running session may import from them; the next pass removes them.
		expect(cacheListing().filter(name => !name.startsWith(".retire-"))).toEqual(copies.toSorted());
		expireGrace(cacheDir);
		await manager.checkPluginCache("fix");
		expect(cacheListing()).toEqual([]);
	});

	it.skipIf(!namesHold255Bytes)("keeps a 248-byte plain directory through a reinstall and its uninstall", async () => {
		const manager = await addMarketplace(248);
		const key = keyFor(248);
		await manager.installPlugin(NAME, MARKET, { scope: "user" });
		const copy = fs.realpathSync(key);
		fs.unlinkSync(key);
		fs.renameSync(copy, key);
		fs.rmSync(currentCopyRecordPath(cacheDir, path.basename(key)));

		const reinstalled = await manager.installPlugin(NAME, MARKET, { force: true, scope: "user" });
		const afterReinstall = await state();
		await manager.uninstallPlugin(ID, "user");

		expect(reinstalled.installPath).toBe(key);
		expect(afterReinstall).toEqual({ registered: [key], link: true, lock: expect.any(Object), loaded: loads });
		expect(await state()).toEqual({ registered: [], link: false, lock: undefined, loaded: nothing });
		// A plain directory at the version path is an older omp's: a moved project may still load it, so it
		// stays. The cost is disk space. The copy the reinstall published waits out its day, then goes.
		expireGrace(cacheDir);
		await manager.checkPluginCache("fix");
		expect(cacheListing()).toEqual([path.basename(key)]);
	});

	it.skipIf(!namesHold255Bytes)(
		"uninstalls a 255-byte plain directory an older omp installed, removing nothing before it can finish",
		async () => {
			const manager = await addMarketplace(255);
			const key = keyFor(255);
			put(path.join(key, "package.json"), {
				name: PACKAGE,
				version: versionFor(255),
				omp: { extensions: ["./extension.ts"] },
			});
			put(path.join(key, "extension.ts"), extensionSource(COMMAND));
			const time = new Date().toISOString();
			put(userRegistry, {
				version: 2,
				plugins: {
					[ID]: [
						{ scope: "user", installPath: key, version: versionFor(255), installedAt: time, lastUpdated: time },
					],
				},
			});
			put(lockPath, {
				plugins: { [PACKAGE]: { version: versionFor(255), enabledFeatures: null, enabled: true } },
				settings: {},
			});
			fs.mkdirSync(path.dirname(link), { recursive: true });
			fs.symlinkSync(key, link, "dir");
			expect((await state()).loaded).toEqual(loads);

			await manager.uninstallPlugin(ID, "user");

			expect(await state()).toEqual({ registered: [], link: false, lock: undefined, loaded: nothing });
			expect(exists(key)).toBe(true);
		},
	);

	it("refuses a 249-byte key before it creates the cache directory", async () => {
		const manager = await addMarketplace(249);

		await expect(manager.installPlugin(NAME, MARKET, { scope: "user" })).rejects.toThrow(
			/Plugin cache name is too long/,
		);
		await expect(manager.validateInstallPlugin(NAME, MARKET, { scope: "user" })).rejects.toThrow(
			/Plugin cache name is too long/,
		);
		expect({ cacheDir: exists(cacheDir), registered: (await state()).registered }).toEqual({
			cacheDir: false,
			registered: [],
		});
	});
});
