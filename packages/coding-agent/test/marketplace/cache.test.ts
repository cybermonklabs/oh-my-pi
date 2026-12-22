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

// ── Helpers ─────────────────────────────────────────────────────────────────

async function mkSourcePlugin(baseDir: string, name: string): Promise<string> {
	const pluginDir = path.join(baseDir, name);
	await fsp.mkdir(pluginDir, { recursive: true });
	await fsp.writeFile(path.join(pluginDir, "plugin.json"), JSON.stringify({ name }));
	return pluginDir;
}

// ── isValidVersionForCache ───────────────────────────────────────────────────

describe("isValidVersionForCache", () => {
	it("accepts common valid version strings", () => {
		expect(isValidVersionForCache("1.0.0")).toBe(true);
		expect(isValidVersionForCache("v2.0.0-beta.1")).toBe(true);
		expect(isValidVersionForCache("abc123")).toBe(true);
		expect(isValidVersionForCache("1.0.0+build.42")).toBe(true);
		expect(isValidVersionForCache("a")).toBe(true);
	});

	it("rejects empty string", () => {
		expect(isValidVersionForCache("")).toBe(false);
	});

	it("rejects double-dot (path traversal attempt)", () => {
		expect(isValidVersionForCache("..")).toBe(false);
	});

	it("rejects forward slash", () => {
		expect(isValidVersionForCache("1.0/0")).toBe(false);
	});

	it("rejects backslash", () => {
		expect(isValidVersionForCache("1.0\\0")).toBe(false);
	});

	it("rejects strings exceeding 128 characters", () => {
		expect(isValidVersionForCache("a".repeat(129))).toBe(false);
		expect(isValidVersionForCache("a".repeat(128))).toBe(true);
	});
});

// ── getCachedPluginPath ──────────────────────────────────────────────────────

describe("getCachedPluginPath", () => {
	it("accepts a mixed-case marketplace name", () => {
		expect(getCachedPluginPath("/cache", "HexRaysSA", "plugin", "1.0.0")).toBe(
			path.join("/cache", "HexRaysSA___plugin___1.0.0"),
		);
	});

	it("throws on invalid marketplace name (slash)", () => {
		expect(() => getCachedPluginPath("/cache", "a/b", "plugin", "1.0.0")).toThrow(/Invalid marketplace name/);
	});

	it("throws on invalid plugin name (space)", () => {
		expect(() => getCachedPluginPath("/cache", "market", "bad plugin", "1.0.0")).toThrow(/Invalid plugin name/);
	});

	it("throws on invalid version containing ..", () => {
		expect(() => getCachedPluginPath("/cache", "market", "plugin", "..")).toThrow(/Invalid version/);
	});
});

// ── cachePlugin / isCached / removeCachedPlugin ──────────────────────────────

describe("cachePlugin, isCached, removeCachedPlugin", () => {
	let tmpDir: string;
	let cacheDir: string;
	let sourceDir: string;

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cache-test-"));
		cacheDir = path.join(tmpDir, "cache");
		sourceDir = path.join(tmpDir, "sources");
		await fsp.mkdir(sourceDir, { recursive: true });
	});

	afterEach(() => {
		removeSyncWithRetries(tmpDir);
	});

	it("isCached returns false before caching", async () => {
		await mkSourcePlugin(sourceDir, "my-plugin");
		expect(isCached(cacheDir, "my-market", "my-plugin", "1.0.0")).toBe(false);
	});

	it("cachePlugin copies the directory and returns absolute cache path", async () => {
		const sourcePath = await mkSourcePlugin(sourceDir, "my-plugin");
		const cached = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");

		expect(cached).toBe(path.join(cacheDir, "my-market___my-plugin___1.0.0"));
		expect(fs.existsSync(cached)).toBe(true);
		expect(fs.existsSync(path.join(cached, "plugin.json"))).toBe(true);
	});

	it("isCached returns true after cachePlugin", async () => {
		const sourcePath = await mkSourcePlugin(sourceDir, "my-plugin");
		await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
		expect(isCached(cacheDir, "my-market", "my-plugin", "1.0.0")).toBe(true);
	});

	it("publishes a complete sibling without moving or changing the previous copy", async () => {
		const sourcePath = await mkSourcePlugin(sourceDir, "my-plugin");
		const first = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
		await fsp.writeFile(path.join(first, "stale.txt"), "old cache only");
		await fsp.writeFile(path.join(sourcePath, "plugin.json"), "rebuilt");

		const second = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
		expect(second.startsWith(`${first}@`)).toBe(true);
		expect(await Bun.file(path.join(first, "plugin.json")).text()).toBe('{"name":"my-plugin"}');
		expect(await Bun.file(path.join(first, "stale.txt")).text()).toBe("old cache only");
		expect(await Bun.file(path.join(second, "plugin.json")).text()).toBe("rebuilt");
		expect(fs.existsSync(path.join(second, "stale.txt"))).toBe(false);
		expect(fs.readdirSync(cacheDir).sort()).toEqual([path.basename(first), path.basename(second)].sort());
	});

	it.skipIf(process.platform === "win32")(
		"preserves source directory modes on both published cache copies",
		async () => {
			const sourcePath = await mkSourcePlugin(sourceDir, "my-plugin");
			await fsp.chmod(sourcePath, 0o751);
			const first = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
			await fsp.chmod(sourcePath, 0o755);
			const second = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");

			expect(first).toBe(path.join(cacheDir, "my-market___my-plugin___1.0.0"));
			expect(second.startsWith(`${first}@`)).toBe(true);
			const [legacyStat, generationStat] = await Promise.all([fsp.stat(first), fsp.stat(second)]);
			expect([legacyStat.mode & 0o777, generationStat.mode & 0o777]).toEqual([0o751, 0o755]);
		},
	);

	it("does not publish a generation whose preparation fails", async () => {
		const sourcePath = await mkSourcePlugin(sourceDir, "my-plugin");
		const first = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
		await expect(
			cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0", async stagingPath => {
				await fsp.writeFile(path.join(stagingPath, ".lsp.json"), "incomplete");
				throw new Error("embedded config preparation failed");
			}),
		).rejects.toThrow("embedded config preparation failed");
		expect(fs.readdirSync(cacheDir)).toEqual([path.basename(first)]);
		expect(fs.existsSync(path.join(first, ".lsp.json"))).toBe(false);
	});

	it("recognizes and removes published generations only for the requested version", async () => {
		const sourcePath = await mkSourcePlugin(sourceDir, "my-plugin");
		const first = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
		const second = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
		const other = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "2.0.0");
		await fsp.rm(first, { recursive: true });

		expect(isCached(cacheDir, "my-market", "my-plugin", "1.0.0")).toBe(true);
		await removeCachedPlugin(cacheDir, "my-market", "my-plugin", "1.0.0");
		expect(fs.existsSync(second)).toBe(false);
		expect(isCached(cacheDir, "my-market", "my-plugin", "1.0.0")).toBe(false);
		expect(fs.existsSync(other)).toBe(true);
	});

	it("does not remove a regular file spelled like a case-distinct cache generation", async () => {
		const sourcePath = await mkSourcePlugin(sourceDir, "my-plugin");
		const legacy = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
		const requested = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "1.0.0");
		const otherVersion = await cachePlugin(sourcePath, cacheDir, "my-market", "my-plugin", "2.0.0");
		const caseVariant = path.join(cacheDir, "my-market___My-Plugin___1.0.0");
		const caseDistinct = !fs.existsSync(caseVariant);
		const suffix = requested.endsWith("@Keep01") ? "@Keep02" : "@Keep01";
		const otherGeneration = `${caseVariant}${suffix}`;
		const unrelatedFile = `${legacy}${suffix}`;
		// These two entries cannot coexist on a case-insensitive filesystem.
		if (caseDistinct) {
			await fsp.mkdir(otherGeneration);
			await fsp.writeFile(path.join(otherGeneration, "plugin.json"), '{"name":"My-Plugin"}');
			await fsp.writeFile(unrelatedFile, "keep this regular file", { flag: "wx" });
		}

		await removeCachedPlugin(cacheDir, "my-market", "my-plugin", "1.0.0");

		expect(fs.existsSync(legacy)).toBe(false);
		expect(fs.existsSync(requested)).toBe(false);
		expect(fs.existsSync(otherVersion)).toBe(true);
		if (caseDistinct) {
			expect(await Bun.file(path.join(otherGeneration, "plugin.json")).json()).toEqual({ name: "My-Plugin" });
			expect(fs.existsSync(unrelatedFile)).toBe(true);
			expect(await Bun.file(unrelatedFile).text()).toBe("keep this regular file");
		}
	});

	it("removeCachedPlugin is a no-op when entry does not exist", async () => {
		// Should not throw
		await expect(removeCachedPlugin(cacheDir, "my-market", "my-plugin", "1.0.0")).resolves.toBeUndefined();
	});
});

// ── cleanOrphanedCache ───────────────────────────────────────────────────────

describe("cleanOrphanedCache", () => {
	let tmpDir: string;
	let cacheDir: string;
	let sourceDir: string;

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-orphan-test-"));
		cacheDir = path.join(tmpDir, "cache");
		sourceDir = path.join(tmpDir, "sources");
		await fsp.mkdir(sourceDir, { recursive: true });
	});

	afterEach(() => {
		removeSyncWithRetries(tmpDir);
	});

	it("returns { removed: 0 } when cacheDir does not exist", async () => {
		const result = await cleanOrphanedCache(cacheDir, new Set());
		expect(result).toEqual({ removed: 0 });
	});

	it("removes entries not in installedPaths", async () => {
		const srcA = await mkSourcePlugin(sourceDir, "plugin-a");
		const srcB = await mkSourcePlugin(sourceDir, "plugin-b");

		const pathA = await cachePlugin(srcA, cacheDir, "mkt", "plugin-a", "1.0.0");
		await cachePlugin(srcB, cacheDir, "mkt", "plugin-b", "1.0.0");

		// Only keep plugin-a; plugin-b is orphaned
		const result = await cleanOrphanedCache(cacheDir, new Set([pathA]));
		expect(result).toEqual({ removed: 1 });
		expect(fs.existsSync(pathA)).toBe(true);
		expect(isCached(cacheDir, "mkt", "plugin-b", "1.0.0")).toBe(false);
	});

	it("removes all entries when installedPaths is empty", async () => {
		const srcA = await mkSourcePlugin(sourceDir, "plugin-a");
		const srcB = await mkSourcePlugin(sourceDir, "plugin-b");

		await cachePlugin(srcA, cacheDir, "mkt", "plugin-a", "1.0.0");
		await cachePlugin(srcB, cacheDir, "mkt", "plugin-b", "2.0.0");

		const result = await cleanOrphanedCache(cacheDir, new Set());
		expect(result).toEqual({ removed: 2 });
		expect(fs.readdirSync(cacheDir)).toHaveLength(0);
	});
});
