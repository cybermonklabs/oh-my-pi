import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getCapability } from "@oh-my-pi/pi-coding-agent/capability";
import { type Hook, hookCapability } from "@oh-my-pi/pi-coding-agent/capability/hook";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/discovery";
import { withOmpExtensionRootScope } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import {
	discoverAndLoadExtensions,
	discoverExtensionPaths,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { discoverSessionExtensionPaths } from "@oh-my-pi/pi-coding-agent/sdk";
import { __saveDirsForTests, getPluginsDir, getProjectAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { filterUserScoped } from "./utils/filter-user-extensions";
import { restoreEnvValue } from "./helpers/settings-test-state";
import { clearDiscoveryCaches } from "./helpers/tcodingagen30-discovery-plugins";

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
			await expect(
				discoverExtensionPaths([packageDir], tempDir.path(), undefined, { ambient: false }),
			).resolves.toEqual([{ path: entry, scope: "explicit" }]);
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

	it("keeps an explicitly selected user plugin explicit without moving its discovered path", async () => {
		// An SDK caller that forwards only explicit entries, and rediscovers ambient ones for another directory, drops a
		// module the user named when its entry reads `user`. Promotion keeps the plugin's entry in place and spelled as
		// the plugin listed it: moving it would reorder loading.
		const restoreDirs = __saveDirsForTests();
		const home = tempDir.join("home");
		const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			// Rebuild the directory resolver, which reads the home directory, so the user plugin root is under `home`.
			// An agent dir outside that home keeps the user's own extensions and the XDG data roots out of view.
			setAgentDir(tempDir.join("agent"));
			const pluginsDir = getPluginsDir();
			if (!pluginsDir.startsWith(home + path.sep)) {
				throw new Error(`Plugin fixture escaped its temporary home: ${pluginsDir}`);
			}
			const pluginDir = path.join(pluginsDir, "node_modules", "user-plugin");
			write(pluginsDir, "package.json", JSON.stringify({ dependencies: { "user-plugin": "1.0.0" } }));
			write(
				pluginDir,
				"package.json",
				JSON.stringify({ name: "user-plugin", version: "1.0.0", omp: { extensions: ["./user-plugin.ts"] } }),
			);
			const installed = write(pluginDir, "user-plugin.ts");
			// The user also names the plugin's file, through a link, after naming another file.
			const other = write(tempDir.path(), "other.ts");
			const selected = tempDir.join("selected.ts");
			fs.symlinkSync(installed, selected, "file");

			const entries = await discoverExtensionPaths([other, selected], tempDir.path(), undefined, { ambient: true });

			expect(entries).toEqual([
				{ path: installed, scope: "explicit" },
				{ path: other, scope: "explicit" },
			]);
		} finally {
			homedir.mockRestore();
			restoreDirs();
		}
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
		const paths = await discoverExtensionPaths([], tempDir.path(), undefined, {
			ambient: true,
			includeAmbientHooks: false,
		});
		expect(paths).toContainEqual({ path: nativeExtensionPath, scope: "project" });
		expect(paths.map(entry => entry.path)).not.toContain(hookPath);
	});

	it("loadExtensions only loads explicit paths without discovery", async () => {
		// Create discoverable extensions (would be found by discoverAndLoadExtensions)
		fs.writeFileSync(path.join(extensionsDir, "discovered.ts"), extensionCodeWithTool("discovered"));

		// Create explicit extension outside discovery path
		const explicitPath = path.join(tempDir.path(), "explicit.ts");
		fs.writeFileSync(explicitPath, extensionCodeWithTool("explicit"));

		// Use loadExtensions directly to skip discovery
		const result = await loadExtensions([explicitPath], tempDir.path());

		expect(result.errors).toHaveLength(0);
		expect(result.extensions).toHaveLength(1);
		expect(result.extensions[0].tools.has("explicit")).toBe(true);
		expect(result.extensions[0].tools.has("discovered")).toBe(false);
	});

	describe("discovery scope boundaries", () => {
		const envKeys = [
			"OMP_PROFILE",
			"PI_PROFILE",
			"PI_CONFIG_DIR",
			"PI_CODING_AGENT_DIR",
			"OMP_CONFIG_ROOT",
			"XDG_DATA_HOME",
			"XDG_STATE_HOME",
			"XDG_CACHE_HOME",
		] as const;
		let savedEnv: Array<string | undefined>;
		let restoreDirs: () => void;
		let userAgent: string;

		beforeEach(() => {
			restoreDirs = __saveDirsForTests();
			savedEnv = envKeys.map(key => process.env[key]);
			for (const key of envKeys) delete process.env[key];
			vi.spyOn(os, "homedir").mockReturnValue(tempDir.join("scope-home"));
			userAgent = tempDir.join("user-agent");
			setAgentDir(userAgent);
			clearDiscoveryCaches();
		});
		afterEach(() => {
			closeExtensionParseCacheForTests();
			clearDiscoveryCaches();
			vi.restoreAllMocks();
			envKeys.forEach((key, index) => restoreEnvValue(key, savedEnv[index]));
			restoreDirs();
		});

		it("distinguishes ambient levels and promotes a project symlink selected explicitly in place", async () => {
			const project = write(extensionsDir, "project.ts", extensionCodeWithTool("project-scope"));
			const user = write(userAgent, "extensions/user.ts", extensionCodeWithTool("user-scope"));
			const nativeHook = hook("native-scope.ts");
			const userHook = write(userAgent, "hooks/pre/user-hook.ts");
			const selected = tempDir.join("project-alias.ts");
			fs.symlinkSync(project, selected, "file");
			const ambient = await discoverExtensionPaths([], tempDir.path());
			expect(ambient).toEqual(
				expect.arrayContaining([
					{ path: project, scope: "project" },
					{ path: user, scope: "user" },
					{ path: nativeHook, scope: "project" },
					{ path: userHook, scope: "user" },
				]),
			);
			const entries = await discoverExtensionPaths([selected], tempDir.path());
			expect(entries.find(entry => entry.path === project)?.scope).toBe("explicit");
			expect(entries.map(entry => entry.path)).toEqual(ambient.map(entry => entry.path));
			const loaded = await loadExtensions(entries.filter(entry => entry.scope === "explicit"), tempDir.path());
			expect(loaded.errors).toEqual([]);
			expect(loaded.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual(["project-scope"]);
		});

		it("keeps installed plugin modules and hooks at their authoritative project or user scope", async () => {
			for (const [pluginsDir, name] of [
				[path.join(agentDir, "plugins"), "project-plugin"],
				[getPluginsDir(), "user-plugin"],
			]) {
				const root = path.join(pluginsDir, "node_modules", name);
				write(pluginsDir, "package.json", JSON.stringify({ dependencies: { [name]: "1.0.0" } }));
				write(
					root,
					"package.json",
					JSON.stringify({ name, version: "1.0.0", omp: { extensions: [`./${name}.ts`] } }),
				);
				write(root, `${name}.ts`, extensionCodeWithTool(name));
				write(root, `hooks/pre/${name}-hook.ts`);
			}
			const entries = await discoverExtensionPaths([], tempDir.path());
			expect(Object.fromEntries(entries.map(entry => [path.basename(entry.path), entry.scope]))).toEqual({
				"project-plugin.ts": "project",
				"project-plugin-hook.ts": "project",
				"user-plugin.ts": "user",
				"user-plugin-hook.ts": "user",
			});
			const loaded = await loadExtensions(entries, tempDir.path());
			expect(loaded.errors).toEqual([]);
			expect(loaded.extensions.flatMap(extension => [...extension.tools.keys()]).sort()).toEqual([
				"project-plugin",
				"user-plugin",
			]);
		});

		it("recognizes only OMP explicit and configured package hooks as explicit", async () => {
			const explicitRoot = tempDir.join("explicit-root");
			const configuredRoot = tempDir.join("configured-root");
			const ownHook = write(explicitRoot, "hooks/pre/own.ts", extensionCodeWithTool("own-hook"));
			const configuredHook = write(configuredRoot, "hooks/pre/configured.ts");
			write(agentDir, "config.yml", `extensions: ${JSON.stringify([configuredRoot])}\n`);
			const foreignPath = write(
				tempDir.path(),
				"foreign/hooks/pre/foreign.ts",
				extensionCodeWithTool("foreign-hook"),
			);
			const foreign: Hook = {
				name: "foreign",
				path: foreignPath,
				type: "pre",
				tool: "*",
				level: "project",
				_source: {
					provider: "claude-plugins",
					providerName: "Claude Code Marketplace",
					path: foreignPath,
					level: "project",
					origin: "explicit",
				},
			};
			const provider = getCapability<Hook>(hookCapability.id)?.providers.find(item => item.id === "claude-plugins");
			if (!provider) throw new Error("claude-plugins hook provider is not registered");
			vi.spyOn(provider, "load").mockResolvedValue({ items: [foreign] });
			const entries = await withOmpExtensionRootScope([explicitRoot], "merge", () =>
				discoverExtensionPaths([explicitRoot, configuredRoot], tempDir.path()),
			);
			expect(entries).toEqual(
				expect.arrayContaining([
					{ path: ownHook, scope: "explicit" },
					{ path: configuredHook, scope: "explicit" },
					{ path: foreignPath, scope: "project" },
				]),
			);
			const loaded = await loadExtensions(entries.filter(entry => entry.scope === "explicit"), tempDir.path());
			expect(loaded.errors).toEqual([]);
			expect(loaded.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual(["own-hook"]);
		});
	});
});
