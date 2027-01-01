/**
 * The runtime lock and the registries are each replaced by one rename of a staged sibling. When the
 * system refuses that rename (Windows answers EPERM for a file another process holds open without
 * shared delete access), the old file must stay where it is: a lock or registry moved or removed first
 * is missing if the process stops before the retry, and then no scope loads the plugins it lists.
 */
import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	writeInstalledPluginsRegistry,
	writeMarketplacesRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry";
import { writePluginRuntimeConfig } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/runtime-config";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

let root: string;

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-state-file-replacement-")));
});

afterEach(() => {
	removeSyncWithRetries(root);
});

const writers = {
	"runtime lock": {
		name: "omp-plugins.lock.json",
		write: (file: string, mark: string) =>
			writePluginRuntimeConfig(file, { plugins: {}, settings: { probe: { mark } } }),
		mark: (file: string) => JSON.parse(fs.readFileSync(file, "utf8")).settings.probe.mark as string,
	},
	"installed plugins registry": {
		name: "installed_plugins.json",
		write: (file: string, mark: string) =>
			writeInstalledPluginsRegistry(file, {
				version: 2,
				plugins: {
					[`${mark}@probe`]: [
						{ scope: "user", installPath: mark, version: "1.0.0", installedAt: mark, lastUpdated: mark },
					],
				},
			}),
		mark: (file: string) => Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).plugins)[0]?.split("@")[0],
	},
	"marketplaces registry": {
		name: "marketplaces.json",
		write: (file: string, mark: string) =>
			writeMarketplacesRegistry(file, {
				version: 1,
				marketplaces: [
					{ name: mark, sourceType: "local", sourceUri: mark, catalogPath: mark, addedAt: mark, updatedAt: mark },
				],
			}),
		mark: (file: string) => JSON.parse(fs.readFileSync(file, "utf8")).marketplaces[0]?.name as string,
	},
};

/** Run `operation` while the code under test takes its Windows branches on this system's filesystem. */
async function withPlatform<T>(platform: "POSIX" | "Windows", operation: () => Promise<T>): Promise<T> {
	if (platform === "POSIX") return operation();
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
	if (!descriptor) throw new Error("process.platform has no property descriptor");
	Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
	try {
		return await operation();
	} finally {
		Object.defineProperty(process, "platform", descriptor);
	}
}

it.each(
	(Object.keys(writers) as Array<keyof typeof writers>).flatMap(writer =>
		(["POSIX", "Windows"] as const).map(platform => [writer, platform] as const),
	),
)("keeps the %s in place when the system refuses its replacement once, with %s rules", async (writer, platform) => {
	const { name, write, mark } = writers[writer];
	const file = path.join(root, name);
	await write(file, "old");
	const moves: string[] = [];
	const gaps: string[] = [];
	let refused = false;
	const observe = (operation: string) => {
		if (!fs.existsSync(file)) gaps.push(operation);
	};
	const spies = [...new Set([fsp, fs.promises])].flatMap(api => {
		const { rename, unlink, rm } = api;
		return [
			spyOn(api, "rename").mockImplementation(async (from, to) => {
				if (to === file && !refused) {
					refused = true;
					throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {
						code: "EPERM",
					});
				}
				await rename(from, to);
				if (from === file) moves.push(`rename to ${path.basename(String(to))}`);
				observe(`rename ${path.basename(String(from))}`);
			}),
			spyOn(api, "unlink").mockImplementation(async target => {
				await unlink(target);
				if (target === file) moves.push("unlink");
				observe(`unlink ${path.basename(String(target))}`);
			}),
			spyOn(api, "rm").mockImplementation(async (target, options) => {
				await rm(target, options);
				if (target === file) moves.push("rm");
				observe(`rm ${path.basename(String(target))}`);
			}),
		];
	});
	let outcome: string;
	try {
		outcome = await withPlatform(platform, () => write(file, "new")).then(
			() => "written",
			(error: unknown) => `rejected ${(error as NodeJS.ErrnoException).code ?? String(error)}`,
		);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	// Windows retries a refused rename in place; elsewhere the refusal is final and the write rejects.
	expect({ refused, moves, gaps, outcome, mark: mark(file), siblings: fs.readdirSync(root) }).toEqual({
		refused: true,
		moves: [],
		gaps: [],
		outcome: platform === "Windows" ? "written" : "rejected EPERM",
		mark: platform === "Windows" ? "new" : "old",
		siblings: [name],
	});
});
