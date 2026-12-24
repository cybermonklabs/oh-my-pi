import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type ExtensionModule, extensionModuleCapability } from "@oh-my-pi/pi-coding-agent/capability/extension-module";
import { type Hook, hookCapability } from "@oh-my-pi/pi-coding-agent/capability/hook";
import type { Provider } from "@oh-my-pi/pi-coding-agent/capability/types";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getCapability, initializeWithSettings } from "@oh-my-pi/pi-coding-agent/discovery";
import { withOmpExtensionRootScope } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import {
	discoverAndLoadExtensions,
	discoverExtensionPaths,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionPathEntry } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { discoverSessionExtensionPaths } from "@oh-my-pi/pi-coding-agent/sdk";
import { getAgentDir, getPluginsDir, getProjectAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { filterUserScoped } from "./utils/filter-user-extensions";

describe("extensions discovery", () => {
	let tempDir: TempDir;
	let extensionsDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-ext-test-");
		agentDir = getProjectAgentDir(tempDir.path());
		extensionsDir = path.join(agentDir, "extensions");
		fs.mkdirSync(extensionsDir, { recursive: true });
		resetSettingsForTest();
	});
	afterEach(() => {
		resetSettingsForTest();
		tempDir.removeSync();
	});

	const discoverForTest = async (configuredPaths: string[] = [], ambient = false) => {
		const paths = ambient ? configuredPaths : [extensionsDir, ...configuredPaths];
		const result = await discoverAndLoadExtensions(paths, tempDir.path(), undefined, undefined, { ambient });
		return {
			...result,
			extensions: filterUserScoped(result.extensions, [tempDir.path(), ...configuredPaths]),
			errors: filterUserScoped(result.errors, [tempDir.path(), ...configuredPaths]),
		};
	};

	const extensionCode = `
		export default function(pi) {
			pi.registerCommand("test", { handler: async () => {} });
		}
	`;

	const extensionCodeWithTool = (toolName: string) => `
		export default function(pi) {
			const { Type } = pi.typebox;
			pi.registerTool({
				name: "${toolName}",
				label: "${toolName}",
				description: "Test tool",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
			});
		}
	`;

	function write(root: string, file: string, content = extensionCode): string {
		const target = path.join(root, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
		return target;
	}

	function manifest(root: string, field: "pi" | "omp", extensions: string[]): void {
		write(root, "package.json", JSON.stringify({ [field]: { extensions } }));
	}

	function hook(
		file: string,
		body = 'export default pi => pi.on("tool_call", async () => ({ block: true }))',
	): string {
		return write(agentDir, `hooks/pre/${file}`, body);
	}

	async function expectDiscovered(relativePaths: string[], configured: string[] = [], ambient = false) {
		const { errors, extensions } = await discoverForTest(configured, ambient);
		expect(errors).toEqual([]);
		expect(extensions.map(extension => path.relative(extensionsDir, extension.path)).sort()).toEqual(
			relativePaths.sort(),
		);
	}

	it("discovers direct files and one-level entries, never recursing further", async () => {
		for (const file of [
			"direct.ts",
			"direct.js",
			"javascript/index.js",
			"typescript/index.js",
			"typescript/index.ts",
			"nested/deep/index.ts",
			"library/helper.ts",
		]) {
			write(extensionsDir, file);
		}
		await expectDiscovered(["direct.ts", "direct.js", "javascript/index.js", "typescript/index.ts"]);
	});

	it("honors multiple manifest entries over index.ts, ignores missing entries, and falls back without a pi field", async () => {
		const pkg = path.join(extensionsDir, "package");
		for (const file of ["index.ts", "src/main.ts", "other.ts"]) write(pkg, file);
		manifest(pkg, "pi", ["./src/main.ts", "./missing.ts", "./other.ts"]);
		write(extensionsDir, "plain/package.json", "{}");
		write(extensionsDir, "plain/index.ts");
		await expectDiscovered(["package/src/main.ts", "package/other.ts", "plain/index.ts"]);
	});

	it("SDK explicit-only discovery loads package hooks without ambient package hooks", async () => {
		const ambientPackage = tempDir.join("ambient-package");
		const packageDir = tempDir.join("explicit-package");
		write(ambientPackage, "hooks/pre/ambient.ts", extensionCodeWithTool("ambient-tool"));
		const main = write(packageDir, "src/main.ts", extensionCodeWithTool("explicit-tool"));
		const pre = write(packageDir, "hooks/pre/read.ts", extensionCodeWithTool("explicit-hook-tool"));
		manifest(packageDir, "omp", ["./src/main.ts"]);

		const settings = await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { extensions: [ambientPackage] },
		});
		const paths = await discoverSessionExtensionPaths(
			{ disableExtensionDiscovery: true, additionalExtensionPaths: [packageDir] },
			tempDir.path(),
			settings,
		);
		const result = await loadExtensions(paths, tempDir.path());

		expect(result.errors).toHaveLength(0);
		expect(result.extensions.map(extension => extension.path)).toEqual([pre, main]);
		expect(result.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual([
			"explicit-hook-tool",
			"explicit-tool",
		]);
	});

	it.each(["explicit-only", "merge"] as const)("takes the %s lane from inherited roots", async mode => {
		const explicit = write(tempDir.path(), "explicit.ts", extensionCodeWithTool("inherited-explicit"));
		const configured = write(tempDir.path(), "configured.ts", extensionCodeWithTool("inherited-configured"));
		const unwanted = write(
			mode === "merge" ? tempDir.path() : extensionsDir,
			"unwanted.ts",
			extensionCodeWithTool("unwanted"),
		);
		const settings = Settings.isolated({ extensions: [unwanted] });
		const paths = await discoverSessionExtensionPaths(
			{
				disableExtensionDiscovery: mode === "merge",
				additionalExtensionPaths: [unwanted],
				extensionRoots: () => ({
					explicit: mode === "explicit-only" ? [explicit] : [],
					mode,
					configured: [configured],
					configuredLevel: "project",
				}),
			},
			tempDir.path(),
			settings,
		);
		const result = await loadExtensions(paths, tempDir.path());
		const tools = result.extensions.flatMap(extension => [...extension.tools.keys()]);
		if (mode === "explicit-only") expect(tools).toEqual(["inherited-explicit"]);
		else {
			expect(tools).toContain("inherited-configured");
			expect(tools).not.toContain("unwanted");
		}
	});

	it("explicit-only discovery ignores unreadable optional hook directories", async () => {
		const packageDir = tempDir.join("explicit-package");
		const entry = write(packageDir, "src/main.ts");
		manifest(packageDir, "omp", ["./src/main.ts"]);

		const permissionError = Object.assign(new Error("permission denied"), { code: "EACCES" });
		const readdirSpy = vi.spyOn(fsPromises, "readdir").mockRejectedValueOnce(permissionError);
		try {
			const entries = await discoverExtensionPaths([packageDir], tempDir.path(), undefined, { ambient: false });
			expect(entries.map(item => item.path)).toEqual([entry]);
		} finally {
			readdirSpy.mockRestore();
		}
	});

	it.each([
		["linked-ts", "index.ts", undefined],
		["linked-js", "index.js", undefined],
		["linked-pi", "src/main.ts", "pi"],
		["linked-omp", "index.ts", "omp"],
		["linked-directory.ts", "index.ts", undefined],
	] as const)("discovers a symlinked directory (%s → %s) exactly once", async (link, file, field) => {
		const realDir = tempDir.join("external");
		write(realDir, file);
		if (field) manifest(realDir, field, [`./${file}`]);
		fs.symlinkSync(realDir, path.join(extensionsDir, link), "dir");
		await expectDiscovered([`${link}/${file}`], [], link.endsWith(".ts"));
	});

	it("discovers a symlinked file, deduplicates its configured target, and ignores dangling links", async () => {
		const realFile = write(tempDir.path(), "external/shared.ts");
		fs.symlinkSync(realFile, path.join(extensionsDir, "linked.ts"), "file");
		fs.symlinkSync(tempDir.join("gone"), path.join(extensionsDir, "broken"), "dir");
		await expectDiscovered(["linked.ts"]);
		await expectDiscovered(["linked.ts"], [realFile]);
	});

	it("does not fall back to index.ts when a configured manifest only declares missing entries", async () => {
		const configuredDir = tempDir.join("configured-package");
		write(configuredDir, "index.ts");
		manifest(configuredDir, "omp", ["./missing.ts"]);
		expect(await discoverExtensionPaths([configuredDir], tempDir.path(), undefined, { ambient: false })).toEqual([]);
	});

	it.each([
		["syntax error", "this is not valid typescript export", undefined],
		[
			"initialization failure",
			'export default () => { throw new Error("Initialization failed!"); }',
			"Initialization failed!",
		],
		["missing default export", "export const notDefault = () => {};", "does not export a valid factory function"],
	] as const)("reports an extension %s", async (_reason, code, message) => {
		const file = write(extensionsDir, "bad.ts", code);
		const result = await discoverForTest();
		expect(result.extensions).toEqual([]);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0].path).toBe(file);
		if (message) expect(result.errors[0].error).toContain(message);
	});

	it("resolves 3rd party npm dependencies (chalk)", async () => {
		// Load the real chalk-logger extension from examples
		const chalkLoggerPath = path.resolve(import.meta.dirname, "..", "examples", "extensions", "chalk-logger.ts");

		const result = await discoverForTest([chalkLoggerPath]);

		expect(result.errors).toHaveLength(0);
		expect(result.extensions).toHaveLength(1);
		expect(result.extensions[0].path).toContain("chalk-logger.ts");
		// The extension registers event handlers, not commands/tools
		expect(result.extensions[0].handlers.size).toBeGreaterThan(0);
	});

	it("resolves dependencies from the extension's own node_modules", async () => {
		const root = tempDir.join("with-deps");
		manifest(root, "omp", ["./index.ts"]);
		write(root, "node_modules/local-tool/package.json", JSON.stringify({ exports: "./index.js" }));
		write(root, "node_modules/local-tool/index.js", 'export default "local-tool";');
		write(
			root,
			"index.ts",
			'import tool from "local-tool";\n' + extensionCodeWithTool("NAME").replaceAll('"NAME"', "tool"),
		);
		const result = await discoverForTest([root]);
		expect(result.errors).toEqual([]);
		expect(result.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual(["local-tool"]);
	});

	it("loads legacy Pi extensions with relative sibling imports", async () => {
		const root = tempDir.join("legacy");
		manifest(root, "pi", ["./index.ts"]);
		write(root, "helper.ts", 'export const tool = "legacy-multi-file-tool";');
		write(
			root,
			"index.ts",
			'import { tool } from "./helper.ts";\n' + extensionCodeWithTool("NAME").replaceAll('"NAME"', "tool"),
		);
		const result = await discoverForTest([root]);
		expect(result.errors).toEqual([]);
		expect(result.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual(["legacy-multi-file-tool"]);
	});

	it("registers message renderers", async () => {
		const extCode = `
			export default function(pi) {
				pi.registerMessageRenderer("my-custom-type", (message, options, theme) => {
					return null; // Use default rendering
				});
			}
		`;
		fs.writeFileSync(path.join(extensionsDir, "with-renderer.ts"), extCode);

		const result = await discoverForTest();

		expect(result.errors).toHaveLength(0);
		expect(result.extensions).toHaveLength(1);
		expect(result.extensions[0].messageRenderers.has("my-custom-type")).toBe(true);
	});

	it("loads discovered hooks despite disabling the same extension-module id", async () => {
		const extensionPath = write(extensionsDir, "guard.ts");
		const hookPath = hook("guard.ts");
		const settings = await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { disabledExtensions: ["extension-module:guard"] },
		});
		initializeWithSettings(settings);
		const result = await discoverForTest([], true);
		expect(result.errors).toEqual([]);
		expect(result.extensions.some(extension => extension.path === extensionPath)).toBe(false);
		expect(result.extensions.find(extension => extension.path === hookPath)?.handlers.has("tool_call")).toBe(true);
	});

	it("can exclude ambient hooks without disabling native provider extensions", async () => {
		const hookPath = hook("models-poison.ts");
		const nativeExtensionPath = write(extensionsDir, "provider.ts");
		const entries = await discoverExtensionPaths([], tempDir.path(), undefined, {
			ambient: true,
			includeAmbientHooks: false,
		});
		const paths = entries.map(entry => entry.path);
		expect(paths).toContain(nativeExtensionPath);
		expect(paths).not.toContain(hookPath);
	});

	it("loadExtensions only loads explicit paths without discovery", async () => {
		// Create discoverable extensions (would be found by discoverAndLoadExtensions)
		fs.writeFileSync(path.join(extensionsDir, "discovered.ts"), extensionCodeWithTool("discovered"));

		// Create explicit extension outside discovery path
		const explicitPath = path.join(tempDir.path(), "explicit.ts");
		fs.writeFileSync(explicitPath, extensionCodeWithTool("explicit"));

		// Use loadExtensions directly to skip discovery
		const result = await loadExtensions([{ path: explicitPath, scope: "explicit" }], tempDir.path());

		expect(result.errors).toHaveLength(0);
		expect(result.extensions).toHaveLength(1);
		expect(result.extensions[0].tools.has("explicit")).toBe(true);
		expect(result.extensions[0].tools.has("discovered")).toBe(false);
	});

	it("loads a bare extension path as the caller's explicit entry", async () => {
		// A caller that passes a path string, not an entry, still loads it: as its own file, which a moved revive keeps.
		const bare = tempDir.join("bare.ts");
		fs.writeFileSync(bare, extensionCodeWithTool("bare"));

		const result = await loadExtensions([bare], tempDir.path());

		expect(result.errors).toEqual([]);
		expect(result.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual(["bare"]);
		expect(result.preparedExtensions?.map(({ path, scope }) => ({ path, scope }))).toEqual([
			{ path: bare, scope: "explicit" },
		]);
	});

	it("discoverExtensionPaths only invokes the native extension-module provider (#4198)", async () => {
		// discoverExtensionPaths only surfaces native-provider paths. Regression:
		// pre-fix it still invoked every extension-module provider's load() and
		// then dropped foreign items, running unused directory walks per startup
		// (worst on Windows). Upstream removed the real foreign providers (claude,
		// codex and opencode in 55237d7e69, gemini in 837854410a), so this case
		// registers a stand-in for one and removes it when the case ends.
		const capability = getCapability<ExtensionModule>(extensionModuleCapability.id);
		expect(capability, "extension-modules capability must be registered").toBeDefined();
		const standIn: Provider<ExtensionModule> = {
			id: "foreign-stand-in",
			displayName: "Foreign stand-in",
			description: "A foreign extension-module provider discoverExtensionPaths must not walk",
			priority: 50,
			load: async () => ({ items: [] }),
		};
		capability?.providers.push(standIn);
		using _standIn = {
			[Symbol.dispose]() {
				const at = capability?.providers.indexOf(standIn) ?? -1;
				if (at !== -1) capability?.providers.splice(at, 1);
			},
		};

		const providers = capability?.providers ?? [];
		const foreignIds = providers.map(p => p.id).filter(id => id !== "native");
		// Guard the invariant this test is defending — without foreign providers
		// the test would trivially pass and hide a future regression.
		expect(foreignIds.length).toBeGreaterThan(0);

		const spies = providers.map(provider => vi.spyOn(provider, "load"));
		try {
			await discoverExtensionPaths([], tempDir.path());

			const callsById = new Map(providers.map((provider, i) => [provider.id, spies[i].mock.calls.length]));
			expect(callsById.get("native")).toBe(1);
			for (const id of foreignIds) {
				expect(callsById.get(id), `foreign provider ${id} must not be walked`).toBe(0);
			}
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	describe("the scope discoverExtensionPaths gives each entry", () => {
		let settingsState: SettingsTestState;
		let userExtensionsDir: string;

		beforeEach(() => {
			settingsState = beginSettingsTest();
			setAgentDir(tempDir.join("agent"));
			userExtensionsDir = path.join(getAgentDir(), "extensions");
			fs.mkdirSync(userExtensionsDir, { recursive: true });
		});
		afterEach(() => {
			restoreSettingsTestState(settingsState);
		});

		/** Each entry under this test's directory, as its file name and scope; a moved revive keeps only `explicit`. */
		const scopes = (entries: ExtensionPathEntry[]) =>
			filterUserScoped(entries, tempDir.path()).map(entry => [path.basename(entry.path), entry.scope] as const);
		const discoverScopes = async (configuredPaths: string[]) =>
			scopes(await discoverExtensionPaths(configuredPaths, tempDir.path(), undefined, { ambient: true }));

		it("is project for a native project module", async () => {
			fs.writeFileSync(path.join(extensionsDir, "own.ts"), extensionCode);

			expect(await discoverScopes([])).toEqual([["own.ts", "project"]]);
		});

		it("is user for an agent-directory module", async () => {
			fs.writeFileSync(path.join(userExtensionsDir, "mine.ts"), extensionCode);

			expect(await discoverScopes([])).toEqual([["mine.ts", "user"]]);
		});

		it("is explicit for a configured path", async () => {
			const configured = tempDir.join("configured.ts");
			fs.writeFileSync(configured, extensionCode);

			expect(await discoverScopes([configured])).toEqual([["configured.ts", "explicit"]]);
		});

		it("is explicit, in one entry, for a project module also passed explicitly", async () => {
			// Found first as the project's own, then as an explicit path: the user chose it, so a moved revive keeps it.
			const both = path.join(extensionsDir, "both.ts");
			fs.writeFileSync(both, extensionCode);

			expect(await discoverScopes([both])).toEqual([["both.ts", "explicit"]]);
		});

		it("is an installed plugin's install scope for its module and hook, project or user", async () => {
			// The user plugin root follows the home directory: one under this test's directory keeps its entries in view.
			const home = tempDir.join("home");
			vi.spyOn(os, "homedir").mockReturnValue(home);
			// On Linux and macOS the resolver prefers `$XDG_DATA_HOME/omp` over the home config root when that
			// directory exists, so the XDG roots are cleared too; the environment is restored after each test.
			for (const key of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete process.env[key];
			// Where the config-root override exists, it replaces the home config root, so it is cleared too.
			delete process.env.OMP_CONFIG_ROOT;
			// Rebuild the directory resolver, which reads the home directory when it is built.
			setAgentDir(getAgentDir());
			/** Installs plugin `name` in `pluginsDir`: a manifest module `<name>.ts` and a hook `<name>-hook.ts`. */
			const install = (pluginsDir: string, name: string) => {
				const pluginDir = path.join(pluginsDir, "node_modules", name);
				const manifest = { name, version: "1.0.0", omp: { extensions: [`./${name}.ts`] } };
				const dependencies = { [name]: manifest.version };
				fs.mkdirSync(path.join(pluginDir, "hooks", "pre"), { recursive: true });
				fs.writeFileSync(path.join(pluginsDir, "package.json"), JSON.stringify({ dependencies }));
				fs.writeFileSync(path.join(pluginDir, "package.json"), JSON.stringify(manifest));
				fs.writeFileSync(path.join(pluginDir, `${name}.ts`), extensionCode);
				fs.writeFileSync(path.join(pluginDir, "hooks", "pre", `${name}-hook.ts`), extensionCode);
			};
			install(path.join(getProjectAgentDir(tempDir.path()), "plugins"), "project-plugin");
			install(getPluginsDir(home), "user-plugin");

			expect(Object.fromEntries(await discoverScopes([]))).toEqual({
				"project-plugin.ts": "project",
				"project-plugin-hook.ts": "project",
				"user-plugin.ts": "user",
				"user-plugin-hook.ts": "user",
			});
		});

		it("is explicit for an explicit or configured package root's hooks; a native hook keeps its level", async () => {
			const projectConfigDir = getProjectAgentDir(tempDir.path());
			const explicitRoot = tempDir.join("explicit-package");
			const configuredRoot = tempDir.join("configured-package");
			const hooks = [
				path.join(projectConfigDir, "hooks", "pre", "native.ts"),
				path.join(explicitRoot, "hooks", "pre", "from-explicit.ts"),
				path.join(configuredRoot, "hooks", "pre", "from-configured.ts"),
			];
			for (const hook of hooks) {
				fs.mkdirSync(path.dirname(hook), { recursive: true });
				fs.writeFileSync(hook, extensionCode);
			}
			// The project's `extensions` setting, which hook discovery reads from disk outside a session.
			fs.writeFileSync(
				path.join(projectConfigDir, "config.yml"),
				`extensions: ${JSON.stringify([configuredRoot])}\n`,
			);

			// A session's `--extension` roots reach hook discovery through its invocation scope.
			const entries = await withOmpExtensionRootScope([explicitRoot], "merge", () =>
				discoverExtensionPaths([explicitRoot, configuredRoot], tempDir.path(), undefined, { ambient: true }),
			);

			expect(Object.fromEntries(scopes(entries))).toEqual({
				"native.ts": "project",
				"from-explicit.ts": "explicit",
				"from-configured.ts": "explicit",
			});
		});

		it("is another provider's hook's own level even where its origin reads `explicit`; an omp-plugins hook of an explicit root is explicit", async () => {
			const explicitRoot = tempDir.join("explicit-package");
			const ownHook = path.join(explicitRoot, "hooks", "pre", "own.ts");
			const foreignHook = tempDir.join("foreign-plugin", "hooks", "pre", "foreign.ts");
			for (const hook of [ownHook, foreignHook]) {
				fs.mkdirSync(path.dirname(hook), { recursive: true });
				fs.writeFileSync(hook, extensionCode);
			}
			// A project hook of a marketplace plugin whose origin, in that provider's own vocabulary, spells `explicit`.
			const foreign: Hook = {
				name: "foreign",
				path: foreignHook,
				type: "pre",
				tool: "*",
				level: "project",
				_source: {
					provider: "claude-plugins",
					providerName: "Claude Code Marketplace",
					path: foreignHook,
					level: "project",
					origin: "explicit",
				},
			};
			const provider = getCapability<Hook>(hookCapability.id)?.providers.find(item => item.id === "claude-plugins");
			if (!provider) throw new Error("the claude-plugins hook provider is not registered");
			vi.spyOn(provider, "load").mockResolvedValue({ items: [foreign] });

			const entries = await withOmpExtensionRootScope([explicitRoot], "merge", () =>
				discoverExtensionPaths([explicitRoot], tempDir.path(), undefined, { ambient: true }),
			);

			expect(Object.fromEntries(scopes(entries))).toEqual({ "own.ts": "explicit", "foreign.ts": "project" });
		});
	});
});
