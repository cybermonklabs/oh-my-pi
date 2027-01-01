import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";

export const marketplace = "race-market";
export const plugin = "race-plugin";
export const control = "control-plugin";
export const version = "1.0.0";
export const logicalKey = `${marketplace}___${plugin}___${version}`;
export const oldCommand = "cache-probe-old";
export const newCommand = "cache-probe-new";
export const controlCommand = "cache-probe-working-control";

export type Mode = "seed" | "read" | "replace";

export interface LoadReceipt {
	pid: number;
	errors: string[];
	extensions: { path: string; commands: string[] }[];
}

export interface Publication {
	kind: "legacy" | "generation";
	pid: number;
	from: string;
	to: string;
}

type Mutation = "rename" | "rm" | "unlink";

export interface WriteReceipt {
	pid: number;
	referencedCacheRemovals: { operation: Mutation; registry: boolean; runtime: boolean }[];
	runtimeLinkGaps: Mutation[];
	runtimeLinkReplacements: string[];
}

export function extensionSource(command: string): string {
	return `export default pi => pi.registerCommand(${JSON.stringify(command)}, { handler: async () => {} });\n`;
}

export function fixturePaths(arm: string) {
	const home = path.join(arm, "home");
	return {
		home,
		project: path.join(arm, "project"),
		catalog: path.join(arm, "market"),
		plugins: path.join(home, ".omp", "plugins"),
	};
}

async function pauseAtPublication(boundary: Publication): Promise<void> {
	if (!process.send) throw new Error("The publication writer has no supervisor IPC channel");
	const released = Promise.withResolvers<void>();
	const onRelease = (message: unknown) => {
		if (message === "release-publication") released.resolve();
		else released.reject(new Error("Invalid publication release"));
	};
	const onDisconnect = () => released.reject(new Error("Supervisor disconnected at publication"));
	process.once("message", onRelease);
	process.once("disconnect", onDisconnect);
	try {
		process.send(boundary);
		await released.promise;
	} finally {
		process.off("message", onRelease);
		process.off("disconnect", onDisconnect);
	}
}

async function runWorker(): Promise<void> {
	const [mode, arm, reportPath, installedPath] = process.argv.slice(2);
	if ((mode !== "seed" && mode !== "read" && mode !== "replace") || !arm || !reportPath) {
		throw new Error("Expected a fixture mode, private arm directory, and receipt path");
	}
	const { home, project, catalog, plugins } = fixturePaths(arm);
	if (os.homedir() !== home || process.cwd() !== project || path.dirname(reportPath) !== arm) {
		throw new Error("The cache publication fixture was not started in its private directories");
	}
	// Each fresh child loads only its mode's entrypoint; seeding never boots extension discovery.
	const { getPluginsDir } = await import("@oh-my-pi/pi-utils/dirs");
	if (getPluginsDir() !== plugins) throw new Error(`Unexpected plugin root: ${getPluginsDir()}`);

	if (mode === "read") {
		const { discoverAndLoadExtensions } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/loader");
		const { extensions, errors } = await discoverAndLoadExtensions([], project);
		const receipt: LoadReceipt = {
			pid: process.pid,
			errors: errors.map(error => `${error.path}: ${error.error}`),
			extensions: extensions.map(ext => ({ path: ext.path, commands: Array.from(ext.commands.keys()) })),
		};
		await Bun.write(reportPath, JSON.stringify(receipt));
		return;
	}

	const { MarketplaceManager } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/manager");
	const { getInstalledPluginsRegistryPath, getMarketplacesCacheDir, getMarketplacesRegistryPath, getPluginsCacheDir } =
		await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry");
	const dirs = {
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
	};
	if (Object.values(dirs).some(file => !file.startsWith(home + path.sep))) {
		throw new Error("Marketplace paths escape the fixture home");
	}
	const manager = new MarketplaceManager(dirs);
	if (mode === "seed") {
		const added = await manager.addMarketplace(catalog);
		if (added.name !== marketplace || added.sourceType !== "local") throw new Error("Wrong fixture marketplace");
		for (const name of [plugin, control]) {
			await manager.installPlugin(name, marketplace, { scope: "user" });
		}
		return;
	}

	const cache = dirs.pluginsCacheDir;
	const logical = path.join(cache, logicalKey);
	if (
		!installedPath ||
		path.dirname(installedPath) !== cache ||
		(installedPath !== logical && !installedPath.startsWith(`${logical}@`))
	) {
		throw new Error("No existing install from this fixture was supplied to the writer");
	}
	const { spyOn } = await import("bun:test"); // Direct Bun writer: intercept I/O without test discovery.
	const runtimeLink = path.join(plugins, "node_modules", plugin);
	const receipt: WriteReceipt = {
		pid: process.pid,
		referencedCacheRemovals: [],
		runtimeLinkGaps: [],
		runtimeLinkReplacements: [],
	};
	const readRuntimeTarget = async () => {
		try {
			return path.resolve(path.dirname(runtimeLink), await fs.readlink(runtimeLink));
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
	};
	const observeRemoval = async (operation: Mutation, file: unknown, perform: () => Promise<void>) => {
		if (file !== installedPath && file !== runtimeLink) return perform();
		const runtimeTarget = await readRuntimeTarget();
		let registryStillReferences = false;
		if (file === installedPath) {
			const registry: { plugins: Record<string, { installPath: string }[]> } = await Bun.file(
				dirs.installedRegistryPath,
			).json();
			registryStillReferences =
				registry.plugins[`${plugin}@${marketplace}`]?.some(entry => entry.installPath === installedPath) ?? false;
		}
		await perform();
		if (file === installedPath && (registryStillReferences || runtimeTarget === installedPath)) {
			receipt.referencedCacheRemovals.push({
				operation,
				registry: registryStillReferences,
				runtime: runtimeTarget === installedPath,
			});
		}
		if (file === runtimeLink && runtimeTarget !== undefined && (await readRuntimeTarget()) === undefined) {
			receipt.runtimeLinkGaps.push(operation);
		}
	};
	const rename = fs.rename;
	const rm = fs.rm;
	const unlink = fs.unlink;
	const rmHook = spyOn(fs, "rm").mockImplementation((file, options) =>
		observeRemoval("rm", file, () => rm(file, options)),
	);
	const unlinkHook = spyOn(fs, "unlink").mockImplementation(file =>
		observeRemoval("unlink", file, () => unlink(file)),
	);
	let observed = false;
	const hook = spyOn(fs, "rename").mockImplementation(async (from, to) => {
		await observeRemoval("rename", from, () => rename(from, to));
		if (to === runtimeLink) {
			const target = await readRuntimeTarget();
			if (target !== undefined) receipt.runtimeLinkReplacements.push(target);
		}
		if (observed) return;
		if (
			typeof from !== "string" ||
			typeof to !== "string" ||
			path.dirname(from) !== cache ||
			path.dirname(to) !== cache
		) {
			return;
		}
		let kind: Publication["kind"];
		let command: string;
		if (from === installedPath && to.startsWith(`${installedPath}.previous-`)) {
			kind = "legacy";
			command = oldCommand;
		} else if (
			from !== installedPath &&
			to !== installedPath &&
			to.startsWith(`${logical}@`) &&
			to.length > logical.length + 1
		) {
			kind = "generation";
			command = newCommand;
		} else {
			return;
		}
		if ((await Bun.file(path.join(to, "extension.ts")).text()) !== extensionSource(command)) {
			throw new Error(`Matched ${kind} rename did not carry the complete expected fixture`);
		}
		observed = true;
		await pauseAtPublication({ kind, pid: process.pid, from, to });
	});
	try {
		await manager.installPlugin(plugin, marketplace, { force: true, scope: "user" });
		if (!observed) throw new Error("The real cache publication did not reach the barrier");
		await Bun.write(reportPath, JSON.stringify(receipt));
	} finally {
		hook.mockRestore();
		unlinkHook.mockRestore();
		rmHook.mockRestore();
		process.disconnect?.();
	}
}

if (import.meta.main) await runWorker();
