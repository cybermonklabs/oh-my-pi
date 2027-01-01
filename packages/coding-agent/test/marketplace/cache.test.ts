import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getCachedPluginPath,
	isValidVersionForCache,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import {
	removeAbandonedStagingCopies,
	stagePluginCache,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/cache-store";
import { hasFsCode, removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { resolvePluginDirectory } from "../../src/extensibility/plugins/marketplace/cache";

describe("isValidVersionForCache", () => {
	it("accepts up to 128 chars without path separators or traversal", () => {
		for (const ok of ["1.0.0", "v2.0.0-beta.1", "1.0.0+build.42", "a".repeat(128)]) {
			expect(isValidVersionForCache(ok)).toBe(true);
		}
		for (const bad of ["a".repeat(129), "", "..", "1.0/0", "1.0\\0"]) expect(isValidVersionForCache(bad)).toBe(false);
	});
});

describe("getCachedPluginPath", () => {
	it.each([
		["a/b", "plugin", "1.0.0", /Invalid marketplace name/],
		["market", "bad plugin", "1.0.0", /Invalid plugin name/],
		["market", "plugin", "..", /Invalid version/],
	])("rejects %p / %p / %p", (market, plugin, version, error) => {
		expect(() => getCachedPluginPath("/cache", market, plugin, version)).toThrow(error);
	});
});

describe("stagePluginCache", () => {
	let tmpDir: string;
	let cacheDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cache-test-"));
		cacheDir = path.join(tmpDir, "cache");
	});

	afterEach(() => {
		removeSyncWithRetries(tmpDir);
	});

	async function publish(source: string): Promise<string> {
		await using staged = await stagePluginCache(source, cacheDir, "HexRaysSA", "p", "1.0.0");
		return await staged.publish();
	}

	it("publishes a complete replacement through the same cache path", async () => {
		const source = path.join(tmpDir, "sources", "p");
		await fsp.mkdir(source, { recursive: true });
		await fsp.writeFile(path.join(source, "plugin.json"), "first");
		const key = await publish(source);
		await fsp.writeFile(path.join(key, "stale.txt"), "old only");

		await fsp.writeFile(path.join(source, "plugin.json"), "second");
		const next = await publish(source);
		expect(next).toBe(path.join(cacheDir, "HexRaysSA___p___1.0.0"));
		// Readers pin the copy the current-copy record names; the version path keeps linking to the first copy.
		const current = await resolvePluginDirectory(key);
		expect(await Bun.file(path.join(current, "plugin.json")).text()).toBe("second");
		expect(await Bun.file(path.join(current, "stale.txt")).exists()).toBe(false);
		expect((await fsp.readdir(cacheDir)).filter(entry => entry.startsWith(".stage-"))).toEqual([]);
	});

	// Only Unix leases leave a file in the cache; a Windows lease is a named mutex.
	it.skipIf(process.platform === "win32")(
		"removes the lease file a stopped install left and keeps the one a live install holds",
		async () => {
			const source = path.join(tmpDir, "sources", "p");
			await fsp.mkdir(source, { recursive: true });
			await fsp.writeFile(path.join(source, "plugin.json"), "{}");
			// This install stops after it publishes: it removes nothing more from the cache.
			const rm = fsp.rm;
			const stop = spyOn(fsp, "rm").mockImplementation(async (target, options) => {
				if (typeof target === "string" && path.dirname(target) === cacheDir) return;
				await rm(target, options);
			});
			try {
				await publish(source);
			} finally {
				stop.mockRestore();
			}

			const live = await stagePluginCache(source, cacheDir, "HexRaysSA", "p", "1.0.0");
			const unpublished = async () => (await fsp.readdir(cacheDir)).filter(entry => entry.startsWith(".stage-"));
			let beforeCleanup: string[];
			let afterCleanup: string[];
			try {
				await live.publish();
				beforeCleanup = await unpublished();
				await removeAbandonedStagingCopies(live.logicalPath);
				afterCleanup = await unpublished();
			} finally {
				await live[Symbol.asyncDispose]();
			}
			// The entry the cleanup keeps is the live install's: it goes when that install ends.
			expect({
				beforeCleanup: beforeCleanup.length,
				afterCleanup: afterCleanup.length,
				afterLiveInstall: await unpublished(),
			}).toEqual({ beforeCleanup: 2, afterCleanup: 1, afterLiveInstall: [] });
		},
	);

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
				if (!hasFsCode(err, "ENAMETOOLONG")) throw err;
				refused = length;
			}
		}
		return accepted;
	}

	/** Cache-key parts, as long as a plugin ID allows, whose name `<marketplace>___<plugin>___<version>` is `length` bytes. */
	function keyOfLength(length: number): [string, string, string] {
		return ["m".repeat(64), "p".repeat(63), "v".padEnd(length - 133, "0")];
	}

	// A copy is the key and a 7-byte suffix (`@_` and five hex digits), and every other name the cache
	// derives from a key has a fixed length, so on a filesystem of 255-byte names a key of 248 bytes, the
	// longest release 1 accepted, fits every name. The expected path follows the documented cache format
	// `<cache>/<marketplace>___<plugin>___<version>`.
	it.skipIf(process.platform === "win32")("installs and reinstalls a 248-byte key", async () => {
		if (longestName(path.join(tmpDir, "probe")) !== 255) return;
		const source = path.join(tmpDir, "sources", "p");
		await fsp.mkdir(source, { recursive: true });
		await fsp.writeFile(path.join(source, "plugin.json"), "{}");
		const [marketplace, plugin, version] = keyOfLength(248);
		const stageAndPublish = async () => {
			await using staged = await stagePluginCache(source, cacheDir, marketplace, plugin, version);
			return await staged.publish();
		};

		const first = await stageAndPublish();
		const second = await stageAndPublish();

		const key = path.join(cacheDir, `${marketplace}___${plugin}___${version}`);
		expect(Buffer.byteLength(path.basename(key))).toBe(248);
		expect(first).toBe(key);
		expect(second).toBe(key);
		expect(fs.readFileSync(path.join(second, "plugin.json"), "utf8")).toBe("{}");
		const copies = fs.readdirSync(cacheDir).filter(name => name.startsWith(`${path.basename(key)}@`));
		expect(copies.map(name => name.slice(path.basename(key).length))).toEqual([
			expect.stringMatching(/^@_[0-9a-f]{5}$/),
			expect.stringMatching(/^@_[0-9a-f]{5}$/),
		]);
	});

	it("refuses a key longer than 248 bytes before it creates the cache directory", async () => {
		const source = path.join(tmpDir, "sources", "p");
		await fsp.mkdir(source, { recursive: true });
		await fsp.writeFile(path.join(source, "plugin.json"), "{}");
		// The longest name a plugin ID and a cache version allow is 261 bytes.
		for (const length of [249, 255, 261]) {
			const [marketplace, plugin, version] = keyOfLength(length);
			await expect(stagePluginCache(source, cacheDir, marketplace, plugin, version)).rejects.toThrow(
				/Plugin cache name is too long/,
			);
			expect(fs.existsSync(cacheDir)).toBe(false);
		}
	});
});
