import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionFactory,
	PreparedExtensionInput,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { markSessionExtensionsRootOwned } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/session-discovery";
import { closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { loadSessionExtensions } from "@oh-my-pi/pi-coding-agent/sdk";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __saveDirsForTests, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { restoreEnvValue } from "./helpers/settings-test-state";
import { clearDiscoveryCaches } from "./helpers/tcodingagen30-discovery-plugins";

const PRINT_CWD = ["-e", "process.stdout.write(process.cwd())"];

/** A real tool call exposes which session's ExtensionAPI the factory captured. */
const cwdTool: ExtensionFactory = api => {
	api.registerTool({
		name: "scope_cwd",
		label: "Scope cwd",
		description: "Report the extension's bound working directory.",
		parameters: api.typebox.Type.Object({}),
		execute: async () => ({
			content: [{ type: "text", text: (await api.exec(process.execPath, PRINT_CWD)).stdout }],
		}),
	});
};

const moduleCode = (name: string) => `export default api => api.registerTool({
	name: ${JSON.stringify(name)}, label: "Scope cwd", description: "Bound cwd",
	parameters: api.typebox.Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text:
		(await api.exec(${JSON.stringify(process.execPath)}, ${JSON.stringify(PRINT_CWD)})).stdout
	}] }),
});`;

describe("SDK scoped and legacy extension inputs", () => {
	it("loads frozen string and scoped paths, then rebinds their tools to a child's cwd", async () => {
		await using kit = new LeanSessionKit("@omp-scope-path-inputs-");
		const bare = kit.dir.join("bare.ts");
		const scoped = kit.dir.join("project.ts");
		const childDir = kit.dir.join("child");
		await fs.mkdir(childDir);
		await Promise.all([Bun.write(bare, moduleCode("bare_cwd")), Bun.write(scoped, moduleCode("project_cwd"))]);
		const paths = Object.freeze([bare, Object.freeze({ path: scoped, scope: "project" as const })]);
		const parent = await kit.start({ preloadedExtensionPaths: paths, toolNames: ["read"] });
		const child = await kit.start({
			cwd: childDir,
			parentTaskPrefix: "scope-child",
			preloadedPreparedExtensions: parent.preparedExtensions,
			toolNames: ["read"],
		});
		for (const [session, cwd] of [[parent, kit.dir.path()], [child, childDir]] as const) {
			for (const name of ["bare_cwd", "project_cwd"]) {
				const tool = session.getToolByName(name);
				if (!tool) throw new Error(`${name} was not registered`);
				expect((await tool.execute("scope-cwd", {})).content).toEqual([
					{ type: "text", text: await fs.realpath(cwd) },
				]);
			}
			expect(session.extensionPaths).toEqual([
				{ path: bare, scope: "explicit" },
				{ path: scoped, scope: "project" },
			]);
		}
	});

	it("binds frozen scopeless host factories as explicit without changing the caller's input", async () => {
		await using kit = new LeanSessionKit("@omp-scope-prepared-inputs-");
		const file = kit.dir.join("host-prepared.ts");
		const prepared: PreparedExtensionInput = Object.freeze({
			path: file,
			resolvedPath: file,
			factory: cwdTool,
			error: null,
		});
		const inputs = Object.freeze([prepared]);
		const session = await kit.start({ preloadedPreparedExtensions: inputs, toolNames: ["read"] });
		const tool = session.getToolByName("scope_cwd");
		if (!tool) throw new Error("host-prepared tool was not registered");
		expect((await tool.execute("host-cwd", {})).content).toEqual([
			{ type: "text", text: await fs.realpath(kit.dir.path()) },
		]);
		expect(session.extensionPaths).toEqual([{ path: file, scope: "explicit" }]);
		expect(session.preparedExtensions?.[0].scope).toBe("explicit");
		expect(prepared.scope).toBeUndefined();
	});

	it("normalizes a frozen caller-loaded result and keeps caller inline tools out of its arrays", async () => {
		await using kit = new LeanSessionKit("@omp-scope-loaded-inputs-");
		const file = kit.dir.join("loaded.ts");
		await Bun.write(file, moduleCode("loaded_cwd"));
		const loaded = await loadExtensions([file], kit.dir.path());
		expect(loaded.errors).toEqual([]);
		const prepared = loaded.preparedExtensions?.[0];
		if (!prepared) throw new Error("file was not prepared");
		const legacy = Object.freeze({
			path: prepared.path,
			resolvedPath: prepared.resolvedPath,
			factory: prepared.factory,
			error: prepared.error,
		});
		const preloaded = Object.freeze({
			...loaded,
			extensions: Object.freeze(loaded.extensions),
			preparedExtensions: Object.freeze([legacy]),
		});
		const { session } = await kit.create({
			preloadedExtensions: preloaded,
			extensions: [cwdTool],
			toolNames: ["read"],
		});
		const tool = session.getToolByName("scope_cwd");
		if (!tool) throw new Error("caller inline tool was not registered");
		expect((await tool.execute("inline-cwd", {})).content).toEqual([
			{ type: "text", text: await fs.realpath(kit.dir.path()) },
		]);
		expect(session.preparedExtensions?.map(({ path, scope }) => ({ path, scope }))).toEqual([
			{ path: file, scope: "explicit" },
			{ path: "<inline-0>", scope: "inline" },
		]);
		expect(session.extensionPaths).toEqual([{ path: file, scope: "explicit" }]);
		expect(preloaded.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual(["loaded_cwd"]);
		expect(Reflect.has(legacy, "scope")).toBe(false);
	});

	it("reimports caller-loaded sources without prepared entries for a child at its own cwd", async () => {
		await using kit = new LeanSessionKit("@omp-scope-loaded-fallback-");
		const file = kit.dir.join("fallback.ts");
		const childDir = kit.dir.join("child");
		await fs.mkdir(childDir);
		await Bun.write(file, moduleCode("fallback_cwd"));
		const loaded = await loadExtensions([file], kit.dir.path());
		expect(loaded.errors).toEqual([]);
		const parent = await kit.start({
			preloadedExtensions: { extensions: loaded.extensions, errors: loaded.errors, runtime: loaded.runtime },
			toolNames: ["read"],
		});
		const child = await kit.start({
			cwd: childDir,
			parentTaskPrefix: "fallback-child",
			preloadedExtensionPaths: parent.extensionPaths,
			toolNames: ["read"],
		});
		const tool = child.getToolByName("fallback_cwd");
		if (!tool) throw new Error("forwarded fallback tool was not registered");
		expect((await tool.execute("fallback-cwd", {})).content).toEqual([
			{ type: "text", text: await fs.realpath(childDir) },
		]);
		expect(child.extensionPaths).toEqual([{ path: file, scope: "explicit" }]);
	});
});

describe("SDK live extension source ownership", () => {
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
	let kit: LeanSessionKit;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		savedEnv = envKeys.map(key => process.env[key]);
		for (const key of envKeys) delete process.env[key];
		kit = new LeanSessionKit("@omp-scope-live-origin-");
		vi.spyOn(os, "homedir").mockReturnValue(kit.dir.join("home"));
		setAgentDir(kit.dir.path());
		setProjectDir(kit.dir.path());
		clearDiscoveryCaches();
	});

	afterEach(async () => {
		try {
			await kit.disposeSessions();
		} finally {
			closeExtensionParseCacheForTests();
			clearDiscoveryCaches();
			vi.restoreAllMocks();
			envKeys.forEach((key, index) => restoreEnvValue(key, savedEnv[index]));
			restoreDirs();
			await kit[Symbol.asyncDispose]();
		}
	});

	it("keeps caller path and legacy deferred tools explicit across ambient refresh and settings removal", async () => {
		const file = kit.dir.join(".omp", "extensions", "caller-path.ts");
		const deferredFile = kit.dir.join(".omp", "extensions", "caller-deferred.ts");
		const childDir = kit.dir.join("child");
		await Promise.all([
			fs.mkdir(childDir),
			Bun.write(file, moduleCode("caller_path_cwd")),
			Bun.write(deferredFile, moduleCode("caller_deferred_cwd")),
		]);
		// Resolution matches ambient discovery without changing the caller's spelling or order.
		const entry = Object.freeze({
			path: `${kit.dir.path()}/.omp/extensions/./caller-path.ts`,
			scope: "explicit" as const,
		});
		const deferred = Object.freeze({ path: deferredFile, scope: "explicit" as const });
		const settings = Settings.isolated({});
		const parent = await kit.start({
			settings,
			disableExtensionDiscovery: false,
			preloadedExtensionPaths: Object.freeze([entry]),
			deferredExtensionPaths: Object.freeze([deferredFile]),
			preloadedCustomToolPaths: [],
			rules: [],
			toolNames: ["read"],
		});
		for (const configured of [[], [file, deferredFile], []]) {
			cfgExtensions.set(settings, configured);
			await parent.refreshProjectScope();
			expect(parent.extensionPaths).toEqual([entry, deferred]);
			const child = await kit.start({
				cwd: childDir,
				parentTaskPrefix: "caller-path-child",
				preloadedPreparedExtensions: parent.preparedExtensions?.filter(prepared => prepared.scope === "explicit"),
				toolNames: ["read"],
			});
			for (const name of ["caller_path_cwd", "caller_deferred_cwd"]) {
				const tool = child.getToolByName(name);
				if (!tool) throw new Error(`${name} was lost when forwarding explicit sources`);
				expect((await tool.execute("caller-path-cwd", {})).content).toEqual([
					{ type: "text", text: await fs.realpath(childDir) },
				]);
			}
		}
	});

	it("restores caller prepared user scope after temporary explicit settings so children retain its tool", async () => {
		const file = kit.dir.join(".omp", "extensions", "caller-prepared.ts");
		const childDir = kit.dir.join("child");
		await Promise.all([fs.mkdir(childDir), Bun.write(file, moduleCode("scope_cwd"))]);
		const prepared: PreparedExtensionInput = Object.freeze({
			path: file,
			resolvedPath: file,
			scope: "user",
			factory: cwdTool,
			error: null,
		});
		const settings = Settings.isolated({});
		const parent = await kit.start({
			settings,
			disableExtensionDiscovery: false,
			preloadedPreparedExtensions: Object.freeze([prepared]),
			preloadedCustomToolPaths: [],
			rules: [],
			toolNames: ["read"],
		});
		for (const [configured, scope] of [[[], "user"], [[file], "explicit"], [[], "user"]] as const) {
			cfgExtensions.set(settings, [...configured]);
			await parent.refreshProjectScope();
			expect(parent.extensionPaths).toEqual([{ path: file, scope }]);
			const child = await kit.start({
				cwd: childDir,
				parentTaskPrefix: "caller-prepared-child",
				preloadedPreparedExtensions: parent.preparedExtensions?.filter(prepared => prepared.scope === scope),
				toolNames: ["read"],
			});
			const tool = child.getToolByName("scope_cwd");
			if (!tool) throw new Error(`caller prepared tool was lost when forwarding ${scope} sources`);
			expect((await tool.execute("caller-prepared-cwd", {})).content).toEqual([
				{ type: "text", text: await fs.realpath(childDir) },
			]);
		}
		expect(prepared.scope).toBe("user");
	});

	it("keeps a public loader's extra path explicit under different session roots and settings changes", async () => {
		const producerDir = kit.dir.join("producer");
		const sessionDir = kit.dir.join("session");
		const childDir = kit.dir.join("child");
		const file = kit.dir.join("session", ".omp", "extensions", "public-loader.ts");
		await Promise.all([
			fs.mkdir(producerDir),
			fs.mkdir(childDir),
			Bun.write(file, moduleCode("public_loader_cwd")),
		]);
		const eventBus = new EventBus();
		const loaded = await loadSessionExtensions(
			{ additionalExtensionPaths: [file] },
			producerDir,
			Settings.isolated({}),
			eventBus,
		);
		expect(loaded.errors).toEqual([]);
		const settings = Settings.isolated({});
		const parent = await kit.start({
			cwd: sessionDir,
			settings,
			eventBus,
			disableExtensionDiscovery: false,
			preloadedExtensions: Object.freeze({
				...loaded,
				extensions: Object.freeze(loaded.extensions),
				preparedExtensions: Object.freeze(loaded.preparedExtensions?.map(prepared => Object.freeze(prepared))),
			}),
			deferredExtensionPaths: loaded.deferredPaths,
			preloadedCustomToolPaths: [],
			rules: [],
			toolNames: ["read"],
		});
		for (const configured of [[], [file], []]) {
			cfgExtensions.set(settings, configured);
			await parent.refreshProjectScope();
			expect(parent.preparedExtensions).toEqual(
				expect.arrayContaining([expect.objectContaining({ path: file, scope: "explicit" })]),
			);
			const child = await kit.start({
				cwd: childDir,
				parentTaskPrefix: "public-loader-child",
				preloadedExtensionPaths: parent.extensionPaths?.filter(entry => entry.scope === "explicit"),
				toolNames: ["read"],
			});
			const tool = child.getToolByName("public_loader_cwd");
			if (!tool) throw new Error("public loader's explicit tool was lost under different session roots");
			expect((await tool.execute("public-loader-cwd", {})).content).toEqual([
				{ type: "text", text: await fs.realpath(childDir) },
			]);
		}
	});

	it("demotes a CLI-owned startup selection to project after settings removal so children retain its tool", async () => {
		const file = kit.dir.join(".omp", "extensions", "cli-owned.ts");
		const childDir = kit.dir.join("child");
		await Promise.all([fs.mkdir(childDir), Bun.write(file, moduleCode("cli_owned_cwd"))]);
		const settings = Settings.isolated({ extensions: [file] });
		const sessionOptions = {
			settings,
			disableExtensionDiscovery: false,
			preloadedCustomToolPaths: [],
			rules: [],
			toolNames: ["read"],
		};
		const eventBus = new EventBus();
		const loaded = await loadSessionExtensions(sessionOptions, kit.dir.path(), settings, eventBus);
		expect(loaded.errors).toEqual([]);
		markSessionExtensionsRootOwned(loaded);
		const parent = await kit.start({
			...sessionOptions,
			eventBus,
			preloadedExtensions: loaded,
			deferredExtensionPaths: loaded.deferredPaths,
		});
		for (const [configured, scope] of [[[file], "explicit"], [[], "project"]] as const) {
			cfgExtensions.set(settings, [...configured]);
			await parent.refreshProjectScope();
			expect(parent.extensionPaths).toEqual([{ path: file, scope }]);
			const child = await kit.start({
				cwd: childDir,
				parentTaskPrefix: "cli-owned-child",
				preloadedPreparedExtensions: parent.preparedExtensions?.filter(prepared => prepared.scope === scope),
				toolNames: ["read"],
			});
			const tool = child.getToolByName("cli_owned_cwd");
			if (!tool) throw new Error(`CLI-owned tool was lost when forwarding ${scope} sources`);
			expect((await tool.execute("cli-owned-cwd", {})).content).toEqual([
				{ type: "text", text: await fs.realpath(childDir) },
			]);
		}
	});
});
