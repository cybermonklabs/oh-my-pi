import { spyOn } from "bun:test";
import { promises as fsPromises, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { currentCopyRecordPath } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/cache";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/manager";
import {
	getInstalledPlugin,
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry";
import { getPluginsDir } from "@oh-my-pi/pi-utils/dirs";

export const marketplace = "race-market";
export const plugin = "race-plugin";
export const pluginId = "race-plugin@race-market";
export const control = "control-plugin";
export const version = "1.0.0";
export const oldCommand = "cache-probe-old";
export const newCommand = "cache-probe-new";
export const controlCommand = "cache-probe-working-control";
export const workerArg = "__omp_test_cache_publication";

export type Mode = "seed" | "read" | "replace" | "kill-at";
/** Link rules a `kill-at` writer follows: POSIX, Windows, or Windows refusing its first record rename. */
export const KILL_PLATFORMS = ["posix", "win32", "win32-refused"] as const;
export type KillPlatform = (typeof KILL_PLATFORMS)[number];
function isKillPlatform(value: string | undefined): value is KillPlatform {
	return KILL_PLATFORMS.some(platform => platform === value);
}
export type PublicationPhase = "before" | "after";

export interface LoadReceipt {
	pid: number;
	errors: string[];
	extensions: { path: string; commands: string[] }[];
}

/** What a `kill-at` writer recorded before each of its writes' kill points, and whether it finished. */
export interface KillReceipt {
	pid: number;
	writes: string[];
	complete: boolean;
}

/**
 * Kill this process with SIGKILL right after the `killAt`th filesystem change `operation` makes (a rename,
 * link, unlink, removal, file write or time change), as a crash or a killed terminal would, after
 * recording the changes so far in `receiptPath`. Records `complete` when the operation makes fewer. With
 * `refuseRecord`, the first rename over a current-copy record fails with EPERM before it moves anything,
 * as Windows answers while another process holds the record without shared delete access.
 */
async function killAfterWrite(
	killAt: number,
	receiptPath: string,
	refuseRecord: boolean,
	operation: () => Promise<unknown>,
): Promise<void> {
	const writes: string[] = [];
	const record = (complete: boolean) =>
		writeFileSync(receiptPath, JSON.stringify({ pid: process.pid, writes, complete } satisfies KillReceipt));
	const wrote = (write: string, file: unknown) => {
		writes.push(`${write} ${path.basename(String(file))}`);
		record(false);
		if (writes.length === killAt) process.kill(process.pid, "SIGKILL");
	};
	for (const api of new Set([fs, fsPromises])) {
		const { rename, symlink, unlink, rm, writeFile, utimes, open } = api;
		spyOn(api, "rename").mockImplementation(async (from, to) => {
			if (refuseRecord && /^\.current-[0-9a-f]{16}$/.test(path.basename(String(to)))) {
				refuseRecord = false;
				wrote("refused rename", to);
				throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {
					code: "EPERM",
				});
			}
			await rename(from, to);
			wrote("rename", to);
		});
		spyOn(api, "symlink").mockImplementation(async (target, file, type) => {
			await symlink(target, file, type);
			wrote("symlink", file);
		});
		spyOn(api, "unlink").mockImplementation(async file => {
			await unlink(file);
			wrote("unlink", file);
		});
		spyOn(api, "rm").mockImplementation(async (file, options) => {
			await rm(file, options);
			wrote("rm", file);
		});
		spyOn(api, "writeFile").mockImplementation(async (file, data, options) => {
			await writeFile(file, data, options);
			wrote("writeFile", file);
		});
		spyOn(api, "utimes").mockImplementation(async (file, atime, mtime) => {
			await utimes(file, atime, mtime);
			wrote("utimes", file);
		});
		spyOn(api, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await open(file, flags, mode);
			if (typeof flags === "string" && /[wax]/.test(flags)) wrote("open", file);
			return handle;
		});
	}
	await operation();
	record(true);
}

export interface Publication {
	phase: PublicationPhase;
	pid: number;
	from: string;
	to: string;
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
	const [mode, arm, reportPath, phase, platform] = process.argv.slice(3);
	if ((mode !== "seed" && mode !== "read" && mode !== "replace" && mode !== "kill-at") || !arm || !reportPath) {
		throw new Error("Expected a fixture mode, private arm directory, and receipt path");
	}
	const { home, project, catalog, plugins } = fixturePaths(arm);
	if (os.homedir() !== home || process.cwd() !== project || path.dirname(reportPath) !== arm) {
		throw new Error("The cache publication fixture was not started in its private directories");
	}
	if (getPluginsDir() !== plugins) throw new Error(`Unexpected plugin root: ${getPluginsDir()}`);

	if (mode === "read") {
		// Discovery alone, as a fresh session runs it: this process constructs no marketplace manager.
		const plugins = await getEnabledPlugins(project);
		const { extensions, errors } = await loadExtensions(plugins.flatMap(resolvePluginExtensionPaths), project);
		const receipt: LoadReceipt = {
			pid: process.pid,
			errors: errors.map(error => `${error.path}: ${error.error}`),
			extensions: extensions.map(ext => ({ path: ext.path, commands: Array.from(ext.commands.keys()) })),
		};
		await Bun.write(reportPath, JSON.stringify(receipt));
		return;
	}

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
		await Bun.write(reportPath, JSON.stringify({ pid: process.pid }));
		return;
	}

	if (mode === "kill-at") {
		const killAt = Number(phase);
		if (!Number.isInteger(killAt) || killAt < 1) throw new Error("Expected the write to kill the writer after");
		if (!isKillPlatform(platform)) throw new Error(`Expected one of ${KILL_PLATFORMS.join(", ")}`);
		// With win32 the code under test takes its Windows branches (junctions, retried renames, no rename
		// over an existing directory) on this system's real filesystem.
		if (platform !== "posix") Object.defineProperty(process, "platform", { value: "win32" });
		await killAfterWrite(killAt, reportPath, platform === "win32-refused", () =>
			manager.installPlugin(plugin, marketplace, { force: true, scope: "user" }),
		);
		return;
	}
	const cache = dirs.pluginsCacheDir;
	const registeredPaths = async () =>
		(getInstalledPlugin(await readInstalledPluginsRegistry(dirs.installedRegistryPath), pluginId) ?? []).map(
			entry => entry.installPath,
		);
	// The seed's registration names the version path, whose current-copy record this reinstall replaces.
	const seeded = await registeredPaths();
	const installedPath = seeded[0];
	if (seeded.length !== 1 || !installedPath || path.dirname(installedPath) !== cache) {
		throw new Error(`The seeded registration does not name one plugin cache key: ${JSON.stringify(seeded)}`);
	}
	if (phase !== "before" && phase !== "after") throw new Error("Expected a publication barrier phase");
	const record = currentCopyRecordPath(cache, path.basename(installedPath));
	let published = false;
	// A reinstall publishes its copy by renaming a new current-copy record over the old one.
	const rename = fs.rename;
	const hook = spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (to !== record || typeof from !== "string") return rename(from, to);
		published = true;
		if (phase === "after") await rename(from, to);
		await pauseAtPublication({ phase, pid: process.pid, from, to });
		if (phase === "before") await rename(from, to);
	});
	try {
		await manager.installPlugin(plugin, marketplace, { force: true, scope: "user" });
		if (!published) throw new Error("The reinstall did not replace the version's current-copy record");
	} finally {
		hook.mockRestore();
		process.disconnect?.();
	}
}

// Bun may enter this file through a preload. Only the supervisor's explicit marker may run a mode.
if (process.argv[2] === workerArg) await runWorker();
