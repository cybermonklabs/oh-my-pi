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
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { discoverExtensionPaths, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import {
	getProjectRegistriesIndexPath,
	MarketplaceManager,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as fsPublication from "@oh-my-pi/pi-natives/fs-publication";
import * as piUtils from "@oh-my-pi/pi-utils";
import fixture from "../fixtures/marketplace-release-1-cache.json";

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
const OLDER_COPY_RE = /^@[a-zA-Z0-9]{6}$/;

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

	// A conversion without an exchanging rename, or a reinstall stopped before its registry write, leaves an
	// indexed project's runtime link naming one of this omp's copies directly. That copy stays however long
	// ago it was replaced, while the link names it.
	it.each(["doctor --fix", "user uninstall"] as const)(
		"keeps this omp's copy an indexed project's runtime link names, a day after it was replaced, through %s",
		async operation => {
			restore("user-and-project-reinstalled");
			await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
			const copy = fs.realpathSync(path.join(cacheDir, KEY));
			const link = runtimeLink(projectRegistry);
			fs.unlinkSync(link);
			fs.symlinkSync(copy, link, "dir");
			// Two more reinstalls: the copy is neither the current nor the previous one any more.
			for (let reinstall = 0; reinstall < 2; reinstall++) {
				await userManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
			}
			expect(fs.realpathSync(path.join(cacheDir, KEY))).not.toBe(copy);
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

	// Release 1 staged each copy as `.<key>XXXXXX` and took no lease, so only age shows it was abandoned.
	it("removes release 1's staging directories once a day old, and keeps younger ones", async () => {
		restore("user-reinstalled");
		const abandoned = path.join(cacheDir, `.${KEY}Qw3rT9`);
		const recent = path.join(cacheDir, `.${KEY}Zx81Lm`);
		for (const staging of [abandoned, recent]) put(path.join(staging, "package.json"), "{}");
		fs.utimesSync(abandoned, PUBLISHED_AT, PUBLISHED_AT);

		await userManager().checkPluginCache("fix");

		expect({ abandoned: exists(abandoned), recent: exists(recent), user: await loadCommands(other, home) }).toEqual({
			abandoned: false,
			recent: true,
			user: loads,
		});
	});

	describe("converting release 1's plain version directory", () => {
		const INTERRUPTION = "test interruption of a plain directory conversion";

		/** Both scopes on a plain directory at the version path, as release 1's first install left them. */
		async function arrangePlainDirectory(): Promise<string> {
			const user = await projectManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "user" });
			await projectManager().installPlugin(PLUGIN, MARKETPLACE, { scope: "project" });
			const key = path.join(cacheDir, KEY);
			expect(user.installPath).toBe(key);
			if (fs.lstatSync(key).isSymbolicLink()) {
				const copy = fs.realpathSync(key);
				fs.unlinkSync(key);
				fs.renameSync(copy, key);
			}
			for (const name of fs.readdirSync(cacheDir)) {
				if (name !== KEY) fs.rmSync(path.join(cacheDir, name), { recursive: true, force: true });
			}
			expect(fs.lstatSync(key).isDirectory()).toBe(true);
			put(path.join(sourcePlugin, "extension.ts"), extensionSource(RELOADED_COMMAND));
			return key;
		}

		/**
		 * Run a same-version user reinstall from the project and stop it before its `stop`th filesystem write
		 * under the cache lock, as a kill would, leaving everything it wrote so far. Returns the writes made,
		 * or undefined when the reinstall finished before it reached that write. Without `exchanges` the
		 * exchanging rename reports itself unsupported, as off Linux.
		 */
		async function reinstallStoppingBefore(stop: number, exchanges: boolean): Promise<string[] | undefined> {
			let locked = false;
			const writes: string[] = [];
			const check = (write: string, file: unknown) => {
				if (!locked) return;
				writes.push(`${write} ${typeof file === "string" ? path.basename(file) : String(file)}`);
				if (writes.length === stop) throw new Error(INTERRUPTION);
			};
			const withFileLock = piUtils.withFileLock;
			const spies: Array<{ mockRestore(): void }> = [
				spyOn(piUtils, "withFileLock").mockImplementation((subject, operation, lockOptions) =>
					withFileLock(
						subject,
						async () => {
							locked = true;
							try {
								return await operation();
							} finally {
								locked = false;
							}
						},
						lockOptions,
					),
				),
			];
			const exchange = fsPublication.renameExchange;
			spies.push(
				spyOn(fsPublication, "renameExchange").mockImplementation(async (from, to) => {
					check("exchange", to);
					return exchanges ? exchange(from, to) : { outcome: "unsupported" };
				}),
			);
			for (const api of [fsp, fs.promises]) {
				const { rename, symlink, unlink, rm, writeFile, utimes } = api;
				spies.push(
					spyOn(api, "rename").mockImplementation(async (from, to) => {
						check("rename", to);
						await rename(from, to);
					}),
					spyOn(api, "symlink").mockImplementation(async (target, file, type) => {
						check("symlink", file);
						await symlink(target, file, type);
					}),
					spyOn(api, "unlink").mockImplementation(async file => {
						check("unlink", file);
						await unlink(file);
					}),
					spyOn(api, "rm").mockImplementation(async (file, rmOptions) => {
						check("rm", file);
						await rm(file, rmOptions);
					}),
					spyOn(api, "writeFile").mockImplementation(async (file, data, writeOptions) => {
						check("writeFile", file);
						await writeFile(file, data, writeOptions);
					}),
					spyOn(api, "utimes").mockImplementation(async (file, atime, mtime) => {
						check("utimes", file);
						await utimes(file, atime, mtime);
					}),
				);
			}
			try {
				await projectManager().installPlugin(PLUGIN, MARKETPLACE, { force: true, scope: "user" });
				return undefined;
			} catch (error) {
				if (!(error instanceof Error) || error.message !== INTERRUPTION) throw error;
				return writes;
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		}

		/** The copy a scope loads: the plain directory's or the reinstall's, never neither and never both. */
		function oneCopy(loaded: Loaded): boolean {
			return (
				loaded.errors.length === 0 &&
				(loaded.commands.join() === COMMAND || loaded.commands.join() === RELOADED_COMMAND)
			);
		}

		/** Stop the conversion after each of its writes in turn; each stop names the write it came after. */
		async function stopAfterEachWrite(
			exchanges: boolean,
		): Promise<{ stops: string[]; unloadable: unknown[]; exchanged: boolean }> {
			const unloadable: unknown[] = [];
			const stops: string[] = [];
			for (let stop = 1; stop < 200; stop++) {
				const key = await arrangePlainDirectory();
				const writes = await reinstallStoppingBefore(stop, exchanges);
				if (!writes) return { stops, unloadable, exchanged: fs.lstatSync(key).isSymbolicLink() };
				const stoppedAfter = writes.at(-2) ?? "nothing";
				stops.push(stoppedAfter);
				// A fresh session in each scope, with no repair between the stop and the load.
				const user = await loadCommands(other, home);
				const inProject = await loadCommands(project, home);
				if (!oneCopy(user) || !oneCopy(inProject)) unloadable.push({ stoppedAfter, user, project: inProject });
				// Back to no install at all, with the marketplace still added, for the next stop.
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
				put(path.join(sourcePlugin, "extension.ts"), extensionSource(COMMAND));
			}
			throw new Error("The reinstall never finished");
		}

		it.skipIf(process.platform !== "linux")(
			"keeps every scope loadable after each write of an exchanging conversion",
			async () => {
				const { stops, unloadable, exchanged } = await stopAfterEachWrite(true);
				expect({ exchanged, unloadable }).toEqual({ exchanged: true, unloadable: [] });
				// The stop right after the exchange is the moment a rename-based conversion lost the plugin.
				expect(stops).toContain(`exchange ${KEY}`);
				expect(stops.length).toBeGreaterThan(5);
			},
			300_000,
		);

		it("keeps every scope loadable after each write of a conversion without an exchanging rename", async () => {
			const { stops, unloadable, exchanged } = await stopAfterEachWrite(false);
			// Without an exchange the plain directory stays, and both scopes name the new copy directly.
			expect({ exchanged, unloadable }).toEqual({ exchanged: false, unloadable: [] });
			expect(stops.length).toBeGreaterThan(3);
			const named = [...(await installPaths(userRegistry)), ...(await installPaths(projectRegistry))];
			expect(named.map(file => path.basename(file).slice(KEY.length))).toEqual([
				expect.stringMatching(OWN_COPY_RE),
				expect.stringMatching(OWN_COPY_RE),
			]);
		}, 300_000);
	});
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

	const onFilesystemWith255ByteNames = () =>
		process.platform !== "win32" && longestName(path.join(root, "probe")) === 255;

	it.each([241, 248])("installs, reinstalls and uninstalls a %i-byte key", async length => {
		if (!onFilesystemWith255ByteNames()) return;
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
		expect(cacheListing()).toEqual([]);
	});

	it("converts a 248-byte plain directory on reinstall and uninstalls it, keeping its legacy copies", async () => {
		if (!onFilesystemWith255ByteNames()) return;
		const manager = await addMarketplace(248);
		const key = keyFor(248);
		await manager.installPlugin(NAME, MARKET, { scope: "user" });
		const copy = fs.realpathSync(key);
		fs.unlinkSync(key);
		fs.renameSync(copy, key);
		for (const name of fs.readdirSync(cacheDir)) {
			if (name.startsWith(".prev-")) fs.unlinkSync(path.join(cacheDir, name));
		}

		const reinstalled = await manager.installPlugin(NAME, MARKET, { force: true, scope: "user" });
		const afterReinstall = await state();
		await manager.uninstallPlugin(ID, "user");

		expect(reinstalled.installPath).toBe(process.platform === "linux" ? key : expect.stringContaining(key));
		expect(afterReinstall).toEqual({
			registered: [reinstalled.installPath],
			link: true,
			lock: expect.any(Object),
			loaded: loads,
		});
		expect(await state()).toEqual({ registered: [], link: false, lock: undefined, loaded: nothing });
		// A plain directory at the version path, and the copy its conversion keeps, are an older omp's:
		// a moved project may still load them, so they stay. The cost is disk space.
		const suffixes = cacheListing()
			.filter(name => name.startsWith(`${path.basename(key)}@`))
			.map(name => name.slice(path.basename(key).length));
		expect({ key: exists(key), legacyCopies: suffixes.filter(suffix => OLDER_COPY_RE.test(suffix)).length }).toEqual({
			key: true,
			legacyCopies: process.platform === "linux" ? 1 : 0,
		});
	});

	it("uninstalls a 255-byte plain directory an older omp installed, removing nothing before it can finish", async () => {
		if (!onFilesystemWith255ByteNames()) return;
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
				[ID]: [{ scope: "user", installPath: key, version: versionFor(255), installedAt: time, lastUpdated: time }],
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
	});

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
