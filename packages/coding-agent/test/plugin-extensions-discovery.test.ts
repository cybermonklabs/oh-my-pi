import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverAndLoadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { __closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { getAgentDir, getPluginsDir, removeSyncWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const currentPiCodingAgentPath = Bun.resolveSync("@oh-my-pi/pi-coding-agent", import.meta.dir);
const currentPiExtensionsPath = Bun.resolveSync("@oh-my-pi/pi-coding-agent/extensibility/extensions", import.meta.dir);

/** The `Symbol.for` key on `globalThis` of the log that each excluded file of the NULL-EXACT fixtures writes. */
const NULL_EXACT_SENSOR = "omp.test.plugin-extensions-discovery.null-exact";
/**
 * The first line of each excluded file: it logs the file's evaluation outside the module, so that an
 * evaluation stays observable after the load.
 */
const SENSOR_LINE = `(globalThis[Symbol.for(${JSON.stringify(NULL_EXACT_SENSOR)})] ??= []).push(import.meta.url);`;
const NATIVE_IMPORT_PATH = path.join(import.meta.dir, "fixtures/plugin-extensions-discovery/native-import.ts");
/** The prefix of the line on which the native child prints its record. */
const NATIVE_RECORD = "NULL_EXACT_NATIVE ";

/** An installed plugin whose entry imports one `#imports` specifier, and the file the excluded alias names. */
interface NullImportPlugin {
	extensionPath: string;
	excludedPath: string;
}

/** How native Bun settled an import of one extension file, and what the excluded file logged in that process. */
interface NativeImportRecord {
	settled: "loaded" | "threw";
	class?: string | null;
	name?: unknown;
	code?: unknown;
	message?: unknown;
	text?: string;
	isError?: boolean;
	evaluations: unknown[];
}

function writePluginRoot(pluginsDir: string, name: string): string {
	const pluginDir = path.join(pluginsDir, "node_modules", name);
	removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
	fs.mkdirSync(path.join(pluginDir, "src"), { recursive: true });
	fs.writeFileSync(
		path.join(pluginsDir, "package.json"),
		JSON.stringify({
			name: "omp-plugins",
			private: true,
			dependencies: {
				[name]: "1.0.0",
			},
		}),
	);
	return pluginDir;
}

function writeNullImportEntry(extensionPath: string, specifier: string): void {
	fs.writeFileSync(
		extensionPath,
		[
			`import { commandName } from ${JSON.stringify(specifier)};`,
			"",
			"export default function(pi) {",
			"\tpi.registerCommand(commandName, { handler: async () => {} });",
			"}",
		].join("\n"),
	);
}

/**
 * The N5 plugin: an exact null `#src/internal` ahead of the `#src/*` wildcard, whose target for that
 * name is the excluded file itself. The entry imports `specifier`: `#src/internal` in the row, and
 * `#src/internal.ts`, which only the wildcard matches, in its sensor control.
 */
function writeNullExactPlugin(pluginsDir: string, specifier: string): NullImportPlugin {
	const pluginDir = writePluginRoot(pluginsDir, "null-exact-import-plugin");
	fs.writeFileSync(
		path.join(pluginDir, "package.json"),
		JSON.stringify({
			name: "null-exact-import-plugin",
			version: "1.0.0",
			imports: {
				"#src/internal": null,
				"#src/*": "./src/*",
			},
			pi: {
				extensions: ["./src/index.ts"],
			},
		}),
	);
	const excludedPath = path.join(pluginDir, "src", "internal.ts");
	fs.writeFileSync(excludedPath, `${SENSOR_LINE}\nexport const commandName = "null-exact-ext";`);
	const extensionPath = path.join(pluginDir, "src", "index.ts");
	writeNullImportEntry(extensionPath, specifier);
	return { extensionPath, excludedPath };
}

/**
 * The `#blocked` plugin: `#blocked` is null under the active `node` condition and names the excluded
 * file only under `default`. Its sensor control adds the `#src/*` wildcard and imports the same file
 * as `#src/blocked.ts`.
 */
function writeNullConditionalPlugin(pluginsDir: string, specifier: string, wildcard: boolean): NullImportPlugin {
	const pluginDir = writePluginRoot(pluginsDir, "null-conditional-import-plugin");
	fs.writeFileSync(
		path.join(pluginDir, "package.json"),
		JSON.stringify({
			name: "null-conditional-import-plugin",
			version: "1.0.0",
			imports: {
				"#blocked": {
					node: null,
					default: "./src/blocked.ts",
				},
				...(wildcard ? { "#src/*": "./src/*" } : {}),
			},
			pi: {
				extensions: ["./src/index.ts"],
			},
		}),
	);
	const excludedPath = path.join(pluginDir, "src", "blocked.ts");
	fs.writeFileSync(excludedPath, `${SENSOR_LINE}\nexport const commandName = "null-conditional-ext";`);
	const extensionPath = path.join(pluginDir, "src", "index.ts");
	writeNullImportEntry(extensionPath, specifier);
	return { extensionPath, excludedPath };
}

/** Run `load` with a fresh NULL-EXACT log on `globalThis`, removed afterwards; return what was logged meanwhile. */
async function withNullExactSensor<T>(load: () => Promise<T>): Promise<{ result: T; evaluations: unknown[] }> {
	const key = Symbol.for(NULL_EXACT_SENSOR);
	const evaluations: unknown[] = [];
	Reflect.set(globalThis, key, evaluations);
	try {
		return { result: await load(), evaluations };
	} finally {
		Reflect.deleteProperty(globalThis, key);
	}
}

/** Import `file` with native Bun, without the loader, in a fresh child with a fixed environment. */
async function nativeImport(file: string, root: string): Promise<NativeImportRecord> {
	const tmp = path.join(root, "native-tmp");
	fs.mkdirSync(tmp, { recursive: true });
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", "--no-install", NATIVE_IMPORT_PATH, file, NULL_EXACT_SENSOR],
		{
			cwd: root,
			env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: tmp, NO_COLOR: "1", TZ: "UTC", LC_ALL: "C.UTF-8" },
			stdout: "pipe",
			stderr: "pipe",
			timeout: 60_000,
			killSignal: "SIGKILL",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.split("\n").find(text => text.startsWith(NATIVE_RECORD));
	if (exitCode !== 0 || line === undefined) {
		throw new Error(`failed setup: the native child printed no record (exit ${exitCode}): ${stderr.slice(-1500)}`);
	}
	return JSON.parse(line.slice(NATIVE_RECORD.length));
}

describe("plugin extension discovery", () => {
	let projectDir: TempDir;
	let tempHome = "";
	const originalAgentDir = getAgentDir();
	const rootEnvVars = [
		"XDG_DATA_HOME",
		"XDG_STATE_HOME",
		"XDG_CACHE_HOME",
		"OMP_CONFIG_ROOT",
		"OMP_DOWNLOAD_ROOT",
	] as const;
	const previousRootEnv = new Map<string, string | undefined>();

	beforeEach(() => {
		projectDir = TempDir.createSync("@pi-plugin-ext-");
		// Redirect the whole config root to an isolated temp home so plugin discovery
		// resolves into `<tempHome>/.omp/plugins` on every platform. Two things are needed:
		//  - mock os.homedir() so configRoot = `<tempHome>/.omp` (the previous
		//    XDG_DATA_HOME redirect was a no-op on Windows, where these tests then wrote
		//    into and rm'd the developer's real `~/.omp/plugins`);
		//  - clear the XDG_* vars, because on Linux/macOS the resolver prefers
		//    `$XDG_DATA_HOME/omp` over the home config root when that dir exists, so an
		//    XDG-migrated environment would otherwise still resolve the real plugins dir;
		//    and the config-root overrides, which replace the home config root outright.
		tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plugin-home-"));
		for (const key of rootEnvVars) {
			previousRootEnv.set(key, process.env[key]);
			delete process.env[key];
		}
		spyOn(os, "homedir").mockReturnValue(tempHome);
		setAgentDir(path.join(tempHome, ".omp", "agent"));

		const pluginsDir = getPluginsDir();
		// Safety gate: never write fixtures outside the temp home. This is the exact
		// failure mode being fixed — a resolver/mock regression that resolves to the real
		// ~/.omp must fail loudly here instead of clobbering the developer's plugins.
		if (!pluginsDir.startsWith(tempHome + path.sep)) {
			throw new Error(`plugin isolation failed: getPluginsDir() resolved outside the temp home: ${pluginsDir}`);
		}
		const pluginDir = path.join(pluginsDir, "node_modules", "@demo", "plugin");
		fs.mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"@demo/plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "@demo/plugin",
				version: "1.0.0",
				omp: {
					extensions: ["./dist/extension.ts"],
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "dist", "extension.ts"),
			`
				export default function(pi) {
					pi.registerCommand("plugin-ext", { handler: async () => {} });
				}
			`,
		);
	});

	afterEach(() => {
		projectDir.removeSync();
		spyOn(os, "homedir").mockRestore();
		for (const [key, value] of previousRootEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		previousRootEnv.clear();
		setAgentDir(originalAgentDir);
		// The legacy Pi parse cache db lives under the temp home's `.omp/cache`;
		// release it so Windows can delete the directory.
		__closeExtensionParseCacheForTests();
		removeSyncWithRetries(tempHome);
	});

	it("loads installed plugin extensions declared in package.json", async () => {
		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path.endsWith(path.join("dist", "extension.ts")));

		expect(result.errors).toHaveLength(0);
		expect(extension).toBeDefined();
		expect(extension?.commands.has("plugin-ext")).toBe(true);
	});

	it("loads installed plugin extensions that detach API methods", async () => {
		const extensionPath = path.join(getPluginsDir(), "node_modules", "@demo", "plugin", "dist", "extension.ts");
		fs.writeFileSync(
			extensionPath,
			`
				export default function(pi) {
					const onAny = pi.on;
					onAny("auto_compaction_start", () => {});
					const onEvent = pi.events.on;
					const emitEvent = pi.events.emit;
					const clearEvents = pi.events.clear;
					let received;
					onEvent("pi:model-adapter/register", payload => {
						received = payload;
					});
					emitEvent("pi:model-adapter/register", { id: "gemini-acp" });
					if (received?.id !== "gemini-acp") {
						throw new Error("detached pi.events.emit/on did not deliver payload");
					}
					clearEvents();
					emitEvent("pi:model-adapter/register", { id: "after-clear" });
					if (received?.id !== "gemini-acp") {
						throw new Error("detached pi.events.clear did not clear listeners");
					}
				}
			`,
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === extensionPath);

		expect(result.errors).toHaveLength(0);
		expect(extension?.handlers.get("auto_compaction_start")).toHaveLength(1);
	});

	it("loads installed legacy Pi plugin extensions from Windows drive-letter paths", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "legacy-pi-plugin");
		const extensionPath = path.join(pluginDir, "dist", "extension.ts");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(path.dirname(extensionPath), { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"legacy-pi-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "legacy-pi-plugin",
				version: "1.0.0",
				pi: {
					extensions: ["./dist/extension.ts"],
				},
			}),
		);
		fs.writeFileSync(
			extensionPath,
			[
				'import * as nodePath from "path";',
				'if (false) import("./optional-missing.js");',
				'import { isToolCallEventType as legacyRoot } from "@mariozechner/pi-coding-agent";',
				'import { isToolCallEventType as legacyExtensions } from "@mariozechner/pi-coding-agent/extensibility/extensions";',
				`import { isToolCallEventType as modernRoot } from ${JSON.stringify(currentPiCodingAgentPath)};`,
				`import { isToolCallEventType as modernExtensions } from ${JSON.stringify(currentPiExtensionsPath)};`,
				"",
				'if (legacyRoot !== modernRoot) throw new Error("legacy root import did not remap");',
				'if (legacyExtensions !== modernExtensions) throw new Error("legacy extension import did not remap");',
				'if (typeof nodePath.join !== "function") throw new Error("node builtin import did not resolve");',
				"",
				"export default function(pi) {",
				"\tconst { Type } = pi.typebox;",
				"\tpi.registerTool({",
				'\t\tname: "legacy-pi-ext",',
				'\t\tdescription: "Legacy Pi extension smoke test",',
				"\t\tparameters: Type.Object({}),",
				'\t\texecute: async () => ({ content: [{ type: "text", text: "ok" }] }),',
				"\t});",
				"}",
			].join("\n"),
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === extensionPath);

		if (process.platform === "win32") {
			expect(extensionPath).toMatch(/^[A-Za-z]:\\/);
		}
		expect(result.errors).toHaveLength(0);
		expect(extension).toBeDefined();
		expect(extension?.tools.has("legacy-pi-ext")).toBe(true);
	});

	it("loads installed legacy Pi plugin extensions that use package imports", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "package-import-plugin");
		const extensionPath = path.join(pluginDir, "src", "index.ts");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(path.join(pluginDir, "src", "feature"), { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"package-import-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "package-import-plugin",
				version: "1.0.0",
				imports: {
					"#src/*": "./src/*",
				},
				pi: {
					extensions: ["./src/index.ts"],
				},
			}),
		);
		fs.writeFileSync(
			extensionPath,
			[
				'import { commandName } from "#src/feature/command";',
				"",
				"export default function(pi) {",
				"\tpi.registerCommand(commandName, { handler: async () => {} });",
				"}",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(pluginDir, "src", "feature", "command.ts"),
			[
				'import { isToolCallEventType as legacyExtensions } from "@earendil-works/pi-coding-agent/extensibility/extensions";',
				`import { isToolCallEventType as modernExtensions } from ${JSON.stringify(currentPiExtensionsPath)};`,
				"",
				'if (legacyExtensions !== modernExtensions) throw new Error("legacy extension import did not remap");',
				'export const commandName = "package-import-ext";',
			].join("\n"),
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === extensionPath);

		expect(result.errors).toHaveLength(0);
		expect(extension).toBeDefined();
		expect(extension?.commands.has("package-import-ext")).toBe(true);
	});

	it("honors package import conditional object order", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "conditional-import-plugin");
		const extensionPath = path.join(pluginDir, "src", "index.ts");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(path.join(pluginDir, "node"), { recursive: true });
		fs.mkdirSync(path.join(pluginDir, "import"), { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"conditional-import-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "conditional-import-plugin",
				version: "1.0.0",
				imports: {
					"#src/*": {
						node: "./node/*",
						import: "./import/*",
					},
				},
				pi: {
					extensions: ["./src/index.ts"],
				},
			}),
		);
		fs.mkdirSync(path.dirname(extensionPath), { recursive: true });
		fs.writeFileSync(
			extensionPath,
			[
				'import { commandName } from "#src/command";',
				"",
				"export default function(pi) {",
				"\tpi.registerCommand(commandName, { handler: async () => {} });",
				"}",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(pluginDir, "node", "command.ts"),
			'export const commandName = "node-conditional-ext";',
		);
		fs.writeFileSync(
			path.join(pluginDir, "import", "command.ts"),
			'export const commandName = "import-conditional-ext";',
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === extensionPath);

		expect(result.errors).toHaveLength(0);
		expect(extension).toBeDefined();
		expect(extension?.commands.has("node-conditional-ext")).toBe(true);
		expect(extension?.commands.has("import-conditional-ext")).toBe(false);
	});

	it("leaves package import aliases that point at non-source files for Bun's native loaders", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "json-import-plugin");
		const extensionPath = path.join(pluginDir, "src", "index.ts");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(path.join(pluginDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"json-import-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "json-import-plugin",
				version: "1.0.0",
				imports: {
					"#schema": "./src/schema.json",
				},
				pi: {
					extensions: ["./src/index.ts"],
				},
			}),
		);
		fs.writeFileSync(path.join(pluginDir, "src", "schema.json"), JSON.stringify({ commandName: "json-schema-ext" }));
		fs.writeFileSync(
			extensionPath,
			[
				'import schema from "#schema" with { type: "json" };',
				"",
				"export default function(pi) {",
				"\tpi.registerCommand(schema.commandName, { handler: async () => {} });",
				"}",
			].join("\n"),
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === extensionPath);

		expect(result.errors).toHaveLength(0);
		expect(extension).toBeDefined();
		expect(extension?.commands.has("json-schema-ext")).toBe(true);
	});

	it("preserves exact null package import exclusions ahead of wildcard fallbacks", async () => {
		const { extensionPath } = writeNullExactPlugin(getPluginsDir(), "#src/internal");
		const { result, evaluations } = await withNullExactSensor(() => discoverAndLoadExtensions([], projectDir.path()));
		const extension = result.extensions.find(ext => ext.path === extensionPath);
		const error = result.errors.find(err => err.path === extensionPath)?.error;
		const words = error?.split(/[\s'"]+/);
		// Bun owns the wording: the row reads the witness's not-found fragment and the key after the loader's real path.
		const entry = fs.realpathSync(extensionPath);
		expect(error, "Bun's not-found refusal of the package #src").toContain("Cannot find package '#src'");
		const queries = words?.filter(word => word.startsWith(entry)).map(word => word.slice(entry.length));
		expect(queries, "the entry's load key alone").toEqual([expect.stringMatching(/^\?(?:mtime|omp-context)=\d+$/)]);
		expect(extension).toBeUndefined();
		expect(evaluations, "the excluded file, the wildcard's target too, is never evaluated").toEqual([]);
	});

	it("preserves active null conditional package import exclusions", async () => {
		const { extensionPath } = writeNullConditionalPlugin(getPluginsDir(), "#blocked", false);
		const { result, evaluations } = await withNullExactSensor(() => discoverAndLoadExtensions([], projectDir.path()));
		const extension = result.extensions.find(ext => ext.path === extensionPath);
		const error = result.errors.find(err => err.path === extensionPath)?.error;
		const words = error?.split(/[\s'"]+/);
		// Bun owns the wording: the row reads the witness's not-found fragment and the key after the loader's real path.
		const entry = fs.realpathSync(extensionPath);
		expect(error, "Bun's not-found refusal of the package #blocked").toContain("Cannot find package '#blocked'");
		const queries = words?.filter(word => word.startsWith(entry)).map(word => word.slice(entry.length));
		expect(queries, "the entry's load key alone").toEqual([expect.stringMatching(/^\?(?:mtime|omp-context)=\d+$/)]);
		expect(extension).toBeUndefined();
		expect(evaluations, "the file that only `default` names is never evaluated").toEqual([]);
	});

	// The two controls below give the excluded file of each fixture, sensor line included, a valid
	// wildcard spelling: a load that evaluates it must log it, so an empty log above is an observation.
	it("NULL-EXACT sensor control: the N5 fixture's wildcard target, imported by a spelling only the wildcard matches, logs its evaluation", async () => {
		const { extensionPath } = writeNullExactPlugin(getPluginsDir(), "#src/internal.ts");

		const { result, evaluations } = await withNullExactSensor(() => discoverAndLoadExtensions([], projectDir.path()));
		const extension = result.extensions.find(ext => ext.path === extensionPath);

		expect(result.errors.filter(err => err.path === extensionPath)).toEqual([]);
		expect(extension?.commands.has("null-exact-ext")).toBe(true);
		expect(evaluations.length, "the sensor logs the wildcard target's evaluation").toBeGreaterThan(0);
	});

	it("NULL-EXACT sensor control: the #blocked fixture's excluded file, imported through an added wildcard, logs its evaluation", async () => {
		const { extensionPath } = writeNullConditionalPlugin(getPluginsDir(), "#src/blocked.ts", true);

		const { result, evaluations } = await withNullExactSensor(() => discoverAndLoadExtensions([], projectDir.path()));
		const extension = result.extensions.find(ext => ext.path === extensionPath);

		expect(result.errors.filter(err => err.path === extensionPath)).toEqual([]);
		expect(extension?.commands.has("null-conditional-ext")).toBe(true);
		expect(evaluations.length, "the sensor logs the wildcard target's evaluation").toBeGreaterThan(0);
	});

	// Native witnesses: the exact fixtures of the two rows above under native Bun, with no loader, each
	// beside its sensor control. Each prints the raw class, code and message of Bun's refusal with the
	// fixture root, so that the rows' discovery strings can be compared with the observed diagnostic.
	it("NULL-EXACT native witness: Bun refuses the N5 fixture's exact null import and never evaluates the excluded file", async () => {
		const pluginsDir = getPluginsDir();
		const exact = writeNullExactPlugin(pluginsDir, "#src/internal");
		const refused = await nativeImport(exact.extensionPath, tempHome);
		const control = writeNullExactPlugin(pluginsDir, "#src/internal.ts");
		const controlled = await nativeImport(control.extensionPath, tempHome);
		console.log(`NULL-EXACT native N5 ${JSON.stringify({ root: tempHome, refused, control: controlled })}`);

		expect(refused.settled, "native Bun refuses the exact null import").toBe("threw");
		expect(refused.evaluations, "native Bun never evaluates the excluded file").toEqual([]);
		expect(controlled.settled, "native Bun loads the wildcard spelling of the same file").toBe("loaded");
		expect(controlled.evaluations.length, "the sensor logs that evaluation under native Bun").toBeGreaterThan(0);
	});

	it("NULL-EXACT native witness: Bun refuses the #blocked fixture's active null condition and never evaluates the excluded file", async () => {
		const pluginsDir = getPluginsDir();
		const exact = writeNullConditionalPlugin(pluginsDir, "#blocked", false);
		const refused = await nativeImport(exact.extensionPath, tempHome);
		const control = writeNullConditionalPlugin(pluginsDir, "#src/blocked.ts", true);
		const controlled = await nativeImport(control.extensionPath, tempHome);
		console.log(`NULL-EXACT native #blocked ${JSON.stringify({ root: tempHome, refused, control: controlled })}`);

		expect(refused.settled, "native Bun refuses the import that the active node condition makes null").toBe("threw");
		expect(refused.evaluations, "native Bun never evaluates the excluded file").toEqual([]);
		expect(controlled.settled, "native Bun loads the wildcard spelling of the same file").toBe("loaded");
		expect(controlled.evaluations.length, "the sensor logs that evaluation under native Bun").toBeGreaterThan(0);
	});

	it("rewrites side-effect imports of package-import aliases and legacy Pi scopes", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "side-effect-plugin");
		const extensionPath = path.join(pluginDir, "src", "index.ts");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(path.join(pluginDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"side-effect-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "side-effect-plugin",
				version: "1.0.0",
				imports: {
					"#src/*": "./src/*",
				},
				pi: {
					extensions: ["./src/index.ts"],
				},
			}),
		);
		fs.writeFileSync(
			extensionPath,
			[
				// Side-effect imports — no `from`, no dynamic `import()`. The
				// regex matchers must walk and rewrite both shapes so the legacy
				// `@earendil-works` import inside `register.ts` resolves to the
				// host `@oh-my-pi` package.
				'import "#src/register";',
				'import "./marker";',
				"",
				"declare global { var __sideEffectMarker: { ok: boolean; runs: number } | undefined; }",
				"",
				"export default function(pi) {",
				'\tif (!globalThis.__sideEffectMarker?.ok) throw new Error("register side-effect did not run");',
				'\tpi.registerCommand("side-effect-ext", { handler: async () => {} });',
				"}",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(pluginDir, "src", "register.ts"),
			[
				'import { isToolCallEventType as legacyExtensions } from "@earendil-works/pi-coding-agent/extensibility/extensions";',
				`import { isToolCallEventType as modernExtensions } from ${JSON.stringify(currentPiExtensionsPath)};`,
				"",
				'if (legacyExtensions !== modernExtensions) throw new Error("legacy side-effect import did not remap");',
				"(globalThis as { __sideEffectMarker?: { ok: boolean; runs: number } }).__sideEffectMarker = { ok: true, runs: 1 };",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(pluginDir, "src", "marker.ts"),
			[
				"const slot = (globalThis as { __sideEffectMarker?: { ok: boolean; runs: number } }).__sideEffectMarker;",
				'if (!slot) throw new Error("relative side-effect import did not run before sibling");',
				"slot.runs += 1;",
			].join("\n"),
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === extensionPath);

		expect(result.errors).toHaveLength(0);
		expect(extension).toBeDefined();
		expect(extension?.commands.has("side-effect-ext")).toBe(true);
		expect((globalThis as { __sideEffectMarker?: { ok: boolean; runs: number } }).__sideEffectMarker).toEqual({
			ok: true,
			runs: 2,
		});
		delete (globalThis as { __sideEffectMarker?: unknown }).__sideEffectMarker;
	});

	it("loads installed plugin extensions whose manifest entry points at a directory with index.ts", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "dir-entry-plugin");
		const extensionDir = path.join(pluginDir, ".pi", "extensions", "dir-entry");
		const extensionPath = path.join(extensionDir, "index.ts");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(extensionDir, { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"dir-entry-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "dir-entry-plugin",
				version: "1.0.0",
				pi: {
					// Directory entry — loader must resolve to the directory's index file.
					extensions: [".pi/extensions/dir-entry"],
				},
			}),
		);
		fs.writeFileSync(
			extensionPath,
			[
				"export default function(pi) {",
				'\tpi.registerCommand("dir-entry-ext", { handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === extensionPath);
		const pluginError = result.errors.find(err => err.path.includes(path.join("dir-entry-plugin", ".pi")));

		expect(pluginError).toBeUndefined();
		expect(extension).toBeDefined();
		expect(extension?.commands.has("dir-entry-ext")).toBe(true);
	});

	it("loads installed plugin extensions whose manifest entry points at a directory of sub-extensions", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "subdir-entry-plugin");
		const extensionDir = path.join(pluginDir, "extensions", "feature");
		const extensionPath = path.join(extensionDir, "index.ts");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(extensionDir, { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"subdir-entry-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "subdir-entry-plugin",
				version: "1.0.0",
				pi: {
					// Directory entry with no direct index — the loader must scan one
					// level and pick up `extensions/<name>/index.ts` (pi package layout).
					extensions: ["./extensions"],
				},
			}),
		);
		fs.writeFileSync(
			extensionPath,
			[
				"export default function(pi) {",
				'\tpi.registerCommand("subdir-entry-ext", { handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === extensionPath);
		const pluginError = result.errors.find(err => err.path.includes("subdir-entry-plugin"));

		expect(pluginError).toBeUndefined();
		expect(extension).toBeDefined();
		expect(extension?.commands.has("subdir-entry-ext")).toBe(true);
	});

	it("resolves a sub-extension directory via its own package.json manifest over a decoy index", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "nested-manifest-plugin");
		const featureDir = path.join(pluginDir, "extensions", "feature");
		const realEntry = path.join(featureDir, "dist", "real-ext.ts");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(path.dirname(realEntry), { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"nested-manifest-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "nested-manifest-plugin",
				version: "1.0.0",
				pi: { extensions: ["./extensions"] },
			}),
		);
		// Child package declares its real entry via its own manifest; the index.ts
		// is a decoy that must NOT win (manifest takes precedence, like the -e scanner).
		fs.writeFileSync(
			path.join(featureDir, "package.json"),
			JSON.stringify({ name: "feature-ext", version: "1.0.0", omp: { extensions: ["./dist/real-ext.ts"] } }),
		);
		fs.writeFileSync(
			realEntry,
			[
				"export default function(pi) {",
				'\tpi.registerCommand("nested-manifest-ext", { handler: async () => {} });',
				"}",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(featureDir, "index.ts"),
			[
				"export default function(pi) {",
				'\tpi.registerCommand("decoy-index-ext", { handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === realEntry);
		const decoy = result.extensions.find(ext => ext.commands.has("decoy-index-ext"));
		const pluginError = result.errors.find(err => err.path.includes("nested-manifest-plugin"));

		expect(pluginError).toBeUndefined();
		expect(extension).toBeDefined();
		expect(extension?.commands.has("nested-manifest-ext")).toBe(true);
		expect(decoy).toBeUndefined();
	});

	it("does not fall back to a decoy index when a sub-extension manifest declares a missing entry", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "missing-decl-plugin");
		const featureDir = path.join(pluginDir, "extensions", "feature");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(featureDir, { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"missing-decl-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "missing-decl-plugin",
				version: "1.0.0",
				pi: { extensions: ["./extensions"] },
			}),
		);
		// The child manifest is authoritative: it declares ./dist/real-ext.ts, which does
		// not exist (e.g. unbuilt). The leftover index.ts must NOT be loaded as a fallback.
		fs.writeFileSync(
			path.join(featureDir, "package.json"),
			JSON.stringify({ name: "feature-ext", version: "1.0.0", omp: { extensions: ["./dist/real-ext.ts"] } }),
		);
		fs.writeFileSync(
			path.join(featureDir, "index.ts"),
			[
				"export default function(pi) {",
				'\tpi.registerCommand("decoy-index-ext", { handler: async () => {} });',
				"}",
			].join("\n"),
		);

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const decoy = result.extensions.find(ext => ext.commands.has("decoy-index-ext"));

		expect(decoy).toBeUndefined();
	});

	it("skips .d.ts declaration files when scanning a flat extensions directory", async () => {
		const pluginsDir = getPluginsDir();
		const pluginDir = path.join(pluginsDir, "node_modules", "dts-plugin");
		const extensionsDir = path.join(pluginDir, "extensions");
		const moduleEntry = path.join(extensionsDir, "ext.js");
		removeSyncWithRetries(path.join(pluginsDir, "node_modules"));
		fs.mkdirSync(extensionsDir, { recursive: true });
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({
				name: "omp-plugins",
				private: true,
				dependencies: {
					"dts-plugin": "1.0.0",
				},
			}),
		);
		fs.writeFileSync(
			path.join(pluginDir, "package.json"),
			JSON.stringify({
				name: "dts-plugin",
				version: "1.0.0",
				omp: { extensions: ["./extensions"] },
			}),
		);
		fs.writeFileSync(
			moduleEntry,
			["export default function(pi) {", '\tpi.registerCommand("dts-ext", { handler: async () => {} });', "}"].join(
				"\n",
			),
		);
		// A sibling declaration file must be ignored — importing it would fail.
		fs.writeFileSync(path.join(extensionsDir, "ext.d.ts"), "export default function (pi: unknown): void;\n");

		const result = await discoverAndLoadExtensions([], projectDir.path());
		const extension = result.extensions.find(ext => ext.path === moduleEntry);
		const declaration = result.extensions.find(ext => ext.path.endsWith("ext.d.ts"));

		expect(result.errors).toHaveLength(0);
		expect(extension).toBeDefined();
		expect(extension?.commands.has("dts-ext")).toBe(true);
		expect(declaration).toBeUndefined();
	});
});
