import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	cachePlugin,
	cleanOrphanedCache,
	getCachedPluginPath,
	isCached,
	isValidVersionForCache,
	removeCachedPlugin,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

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

describe("plugin cache", () => {
	let tmpDir: string;
	let cacheDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cache-test-"));
		cacheDir = path.join(tmpDir, "cache");
	});

	afterEach(() => {
		removeSyncWithRetries(tmpDir);
	});

	async function writeSource(name: string): Promise<string> {
		const source = path.join(tmpDir, "sources", name);
		await fsp.mkdir(source, { recursive: true });
		await fsp.writeFile(path.join(source, "plugin.json"), JSON.stringify({ name }));
		return source;
	}

	async function cacheSource(name: string, version = "1.0.0"): Promise<{ source: string; cached: string }> {
		const source = await writeSource(name);
		return { source, cached: await cachePlugin(source, cacheDir, "HexRaysSA", name, version) };
	}

	it("caches (mixed-case marketplace), reports, and removes an entry; removing a missing entry is a no-op", async () => {
		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(false);
		const { cached } = await cacheSource("p");
		expect(cached).toBe(path.join(cacheDir, "HexRaysSA___p___1.0.0"));
		expect(fs.existsSync(path.join(cached, "plugin.json"))).toBe(true);
		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(true);

		await removeCachedPlugin(cacheDir, "HexRaysSA", "p", "1.0.0");
		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(false);
		await expect(removeCachedPlugin(cacheDir, "HexRaysSA", "p", "1.0.0")).resolves.toBeUndefined();
	});

	it("recognizes and removes published generations only for the requested version", async () => {
		const { source, cached: first } = await cacheSource("p");
		const second = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");
		const other = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "2.0.0");
		await fsp.rm(first, { recursive: true });

		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(true);
		await removeCachedPlugin(cacheDir, "HexRaysSA", "p", "1.0.0");
		expect(fs.existsSync(second)).toBe(false);
		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(false);
		expect(fs.existsSync(other)).toBe(true);
	});

	it("does not remove a regular file spelled like a case-distinct cache generation", async () => {
		const { source, cached: legacy } = await cacheSource("p");
		const requested = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");
		const otherVersion = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "2.0.0");
		const caseVariant = path.join(cacheDir, "HexRaysSA___P___1.0.0");
		const caseDistinct = !fs.existsSync(caseVariant);
		const suffix = requested.endsWith("@Keep01") ? "@Keep02" : "@Keep01";
		const otherGeneration = `${caseVariant}${suffix}`;
		const unrelatedFile = `${legacy}${suffix}`;
		// These two entries cannot coexist on a case-insensitive filesystem.
		if (caseDistinct) {
			await fsp.mkdir(otherGeneration);
			await fsp.writeFile(path.join(otherGeneration, "plugin.json"), '{"name":"P"}');
			await fsp.writeFile(unrelatedFile, "keep this regular file", { flag: "wx" });
		}

		await removeCachedPlugin(cacheDir, "HexRaysSA", "p", "1.0.0");

		expect(fs.existsSync(legacy)).toBe(false);
		expect(fs.existsSync(requested)).toBe(false);
		expect(fs.existsSync(otherVersion)).toBe(true);
		if (caseDistinct) {
			expect(await Bun.file(path.join(otherGeneration, "plugin.json")).json()).toEqual({ name: "P" });
			expect(await Bun.file(unrelatedFile).text()).toBe("keep this regular file");
		}
	});

	it("publishes a complete sibling without moving or changing the previous copy", async () => {
		const { source, cached: first } = await cacheSource("p");
		await fsp.writeFile(path.join(first, "stale.txt"), "old cache only");
		await fsp.writeFile(path.join(source, "plugin.json"), "rebuilt");

		const second = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");
		expect(second.startsWith(`${first}@`)).toBe(true);
		expect(await Bun.file(path.join(first, "plugin.json")).text()).toBe('{"name":"p"}');
		expect(await Bun.file(path.join(first, "stale.txt")).text()).toBe("old cache only");
		expect(await Bun.file(path.join(second, "plugin.json")).text()).toBe("rebuilt");
		expect(fs.existsSync(path.join(second, "stale.txt"))).toBe(false);
		expect(fs.readdirSync(cacheDir).sort()).toEqual([path.basename(first), path.basename(second)].sort());
	});

	it.skipIf(process.platform === "win32")(
		"preserves source directory modes on both published cache copies",
		async () => {
			const source = await writeSource("p");
			await fsp.chmod(source, 0o751);
			const first = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");
			await fsp.chmod(source, 0o755);
			const second = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");

			expect(first).toBe(path.join(cacheDir, "HexRaysSA___p___1.0.0"));
			expect(second.startsWith(`${first}@`)).toBe(true);
			const [legacyStat, generationStat] = await Promise.all([fsp.stat(first), fsp.stat(second)]);
			expect([legacyStat.mode & 0o777, generationStat.mode & 0o777]).toEqual([0o751, 0o755]);
		},
	);

	it("does not publish a generation whose preparation fails", async () => {
		const { source, cached: first } = await cacheSource("p");
		await expect(
			cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0", async stagingPath => {
				await fsp.writeFile(path.join(stagingPath, ".lsp.json"), "incomplete");
				throw new Error("embedded config preparation failed");
			}),
		).rejects.toThrow("embedded config preparation failed");
		expect(fs.readdirSync(cacheDir)).toEqual([path.basename(first)]);
		expect(fs.existsSync(path.join(first, ".lsp.json"))).toBe(false);
	});

	it("cleanOrphanedCache removes entries not in installedPaths", async () => {
		expect(await cleanOrphanedCache(cacheDir, new Set())).toEqual({ removed: 0 });
		const { cached: pathA } = await cacheSource("plugin-a");
		await cacheSource("plugin-b", "2.0.0");

		expect(await cleanOrphanedCache(cacheDir, new Set([pathA]))).toEqual({ removed: 1 });
		expect(fs.existsSync(pathA)).toBe(true);
		expect(isCached(cacheDir, "HexRaysSA", "plugin-b", "2.0.0")).toBe(false);

		expect(await cleanOrphanedCache(cacheDir, new Set())).toEqual({ removed: 1 });
		expect(fs.readdirSync(cacheDir)).toHaveLength(0);
	});
});
