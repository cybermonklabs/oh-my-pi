import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type EmbeddedAddon,
	type EmbeddedAddonFile,
	embeddedAddonPath,
	extractEmbeddedAddon,
	pruneStaleEmbeddedAddons,
} from "../native/loader-state.js";
import { embeddedAddonFiles } from "../scripts/embed-native";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

/** A native dir holding `addons` (filename → contents). */
async function nativeDirWith(addons: Record<string, string>): Promise<string> {
	const nativeDir = tempDir("pi-natives-embed-");
	for (const name in addons) await Bun.write(path.join(nativeDir, name), addons[name]);
	return nativeDir;
}

describe("native addon embedding", () => {
	it.each([
		["a longer release stamp that starts with the expected version", `binaryPI_NATIVES_VERSION_STAMP:18.1.10\0\0`],
		["a longer legacy sentinel export that starts with the expected version", "binary__piNativesV18_1_10\0"],
		["an unstamped addon", `binaryPI_NATIVES_VERSION_STAMP:${"\0".repeat(39)}`],
	])("rejects %s", async (_label, contents) => {
		const nativeDir = await nativeDirWith({ "pi_natives.win32-arm64.node": contents });
		await expect(
			embeddedAddonFiles({ platform: "win32", arch: "arm64", nativeDir, version: "18.1.1" }),
		).rejects.toThrow("does not carry the @oh-my-pi/pi-natives@18.1.1 version stamp");
	});

	it("embeds identical addon bytes identically", async () => {
		const stamp = "PI_NATIVES_VERSION_STAMP:18.1.1\0";
		const addon = "pi_natives.linux-x64.node";
		const nativeDir = await nativeDirWith({
			[addon]: `addon ${stamp}`.repeat(64),
			// Without `modern`, a binary embeds its one addon whatever else the directory holds.
			"pi_natives.linux-x64-modern.node": `unselected ${stamp}`,
			"pi_natives.linux-x64-baseline.node": `unselected ${stamp}`,
		});
		const embed = () => embeddedAddonFiles({ platform: "linux", arch: "x64", nativeDir, version: "18.1.1" });
		const first = await embed();
		// Distinct mtimes must not leak into the embedded bytes.
		await fs.utimes(path.join(nativeDir, addon), 1, 1);
		expect(Object.keys(first).map(key => path.basename(key))).toEqual([
			"pi_natives.linux-x64.node.zst",
			"embedded-addon.js",
		]);
		expect(await embed()).toEqual(first);
	});

	it("embeds the x86-64-v3 addon beside the x86-64-v2 one with `modern`, and no other variant file", async () => {
		const stamp = "PI_NATIVES_VERSION_STAMP:18.1.1\0";
		const modern = "pi_natives.linux-x64-modern.node";
		const nativeDir = await nativeDirWith({
			"pi_natives.linux-x64.node": `addon ${stamp}`.repeat(64),
			[modern]: `modern ${stamp}`.repeat(64),
			"pi_natives.linux-x64-baseline.node": `unselected ${stamp}`,
		});
		const embed = () =>
			embeddedAddonFiles({ platform: "linux", arch: "x64", modern: true, nativeDir, version: "18.1.1" });
		const first = await embed();
		await fs.utimes(path.join(nativeDir, modern), 1, 1);
		expect(Object.keys(first).map(key => path.basename(key))).toEqual([
			"pi_natives.linux-x64.node.zst",
			"pi_natives.linux-x64-modern.node.zst",
			"embedded-addon.js",
		]);
		expect(await embed()).toEqual(first);
	});

	it("refuses to embed with `modern` when the modern addon is missing", async () => {
		const nativeDir = await nativeDirWith({ "pi_natives.linux-x64.node": "addon PI_NATIVES_VERSION_STAMP:18.1.1\0" });
		const expected = path.join(await fs.realpath(nativeDir), "pi_natives.linux-x64-modern.node");
		await expect(
			embeddedAddonFiles({ platform: "linux", arch: "x64", modern: true, nativeDir, version: "18.1.1" }),
		).rejects.toThrow(`No native addon found for linux-x64: expected ${expected}`);
	});

	it("names each build by a digest of its addons' bytes, not their size", async () => {
		const root = tempDir("pi-natives-embed-");
		try {
			const digests: string[] = [];
			for (const build of ["A", "B"]) {
				const nativeDir = path.join(root, build, "native");
				const outDir = path.join(root, build, "out");
				await Bun.write(
					path.join(nativeDir, "pi_natives.win32-arm64.node"),
					`build ${build} binary__piNativesV18_1_1\0`,
				);
				const files = await embeddedAddonFiles({ platform: "win32", arch: "arm64", nativeDir, version: "18.1.1" });
				for (const filePath in files) await Bun.write(path.join(outDir, path.basename(filePath)), files[filePath]);
				// Dynamic: the manifest under test is generated into a per-test temp dir.
				const { embeddedAddon }: { embeddedAddon: EmbeddedAddon } = await import(
					path.join(outDir, "embedded-addon.js")
				);
				expect(embeddedAddon.file.sha256).toMatch(/^[0-9a-f]{64}$/);
				digests.push(embeddedAddon.file.sha256);
			}
			expect(digests[0]).not.toBe(digests[1]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("emits a manifest whose zstd frames the loader extracts back to the addon", async () => {
		// A pre-stamp addon whose legacy sentinel matches the version (the loader accepts it).
		const addon = "binary__piNativesV18_1_1\0";
		const nativeDir = await nativeDirWith({ "pi_natives.win32-arm64.node": addon });
		const outDir = tempDir("pi-natives-embed-out-");
		const cacheDir = tempDir("pi-natives-embed-cache-");
		const files = await embeddedAddonFiles({ platform: "win32", arch: "arm64", nativeDir, version: "18.1.1" });
		for (const filePath in files) await Bun.write(path.join(outDir, path.basename(filePath)), files[filePath]);

		// Dynamic: the manifest under test is generated into a per-test temp dir.
		const { embeddedAddon }: { embeddedAddon: EmbeddedAddon } = await import(path.join(outDir, "embedded-addon.js"));
		expect(embeddedAddon).toEqual({
			platformTag: "win32-arm64",
			version: "18.1.1",
			file: {
				filename: "pi_natives.win32-arm64.node",
				size: addon.length,
				sha256: new Bun.CryptoHasher("sha256").update(addon).digest("hex"),
				zstdPath: path.join(await fs.realpath(outDir), "pi_natives.win32-arm64.node.zst"),
			},
		});
		const extracted = embeddedAddonPath(cacheDir, embeddedAddon.file);
		expect(extractEmbeddedAddon({ file: embeddedAddon.file, targetDir: cacheDir })).toBe(extracted);
		expect(await Bun.file(extracted).text()).toBe(addon);
	});

	it("emits a modern entry beside `file` with `modern`, each extracting back to its own addon", async () => {
		const addons: Record<string, string> = {
			"pi_natives.linux-x64.node": "x86-64-v2 binary__piNativesV18_1_1\0",
			"pi_natives.linux-x64-modern.node": "x86-64-v3 binary__piNativesV18_1_1\0",
		};
		const nativeDir = await nativeDirWith(addons);
		const outDir = tempDir("pi-natives-embed-out-");
		const cacheDir = tempDir("pi-natives-embed-cache-");
		const files = await embeddedAddonFiles({
			platform: "linux",
			arch: "x64",
			modern: true,
			nativeDir,
			version: "18.1.1",
		});
		for (const filePath in files) await Bun.write(path.join(outDir, path.basename(filePath)), files[filePath]);
		const realOutDir = await fs.realpath(outDir);
		const entry = (filename: string): EmbeddedAddonFile => ({
			filename,
			size: addons[filename].length,
			sha256: new Bun.CryptoHasher("sha256").update(addons[filename]).digest("hex"),
			zstdPath: path.join(realOutDir, `${filename}.zst`),
		});

		// Dynamic: the manifest under test is generated into a per-test temp dir.
		const { embeddedAddon }: { embeddedAddon: EmbeddedAddon } = await import(path.join(outDir, "embedded-addon.js"));
		expect(embeddedAddon).toEqual({
			platformTag: "linux-x64",
			version: "18.1.1",
			file: entry("pi_natives.linux-x64.node"),
			modern: entry("pi_natives.linux-x64-modern.node"),
		});
		for (const file of [embeddedAddon.file, embeddedAddon.modern!]) {
			expect(extractEmbeddedAddon({ file, targetDir: cacheDir })).toBe(embeddedAddonPath(cacheDir, file));
			expect(await Bun.file(embeddedAddonPath(cacheDir, file)).text()).toBe(addons[file.filename]);
		}
	});
});

describe("embedded addon extraction", () => {
	let testDir: string;

	async function embeddedFile(filename: string, label: string, content: string): Promise<EmbeddedAddonFile> {
		const zstdPath = path.join(testDir, `${label}-${filename}.zst`);
		await Bun.write(zstdPath, Bun.zstdCompressSync(Buffer.from(content)));
		const sha256 = new Bun.CryptoHasher("sha256").update(content).digest("hex");
		return { filename, size: Buffer.byteLength(content), sha256, zstdPath };
	}
	const extract = (file: EmbeddedAddonFile) => extractEmbeddedAddon({ file, targetDir: testDir });
	const readExtracted = (file: EmbeddedAddonFile) => Bun.file(embeddedAddonPath(testDir, file)).text();

	beforeEach(() => {
		testDir = tempDir("natives-embedded-");
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("extracts the bundled addon to its build's path and skips a build already extracted", async () => {
		const file = await embeddedFile("pi_natives.linux-x64.node", "bb02", "native addon");
		expect(extract(file)).toBe(embeddedAddonPath(testDir, file));
		expect(await readExtracted(file)).toBe("native addon");
		expect(extract(file)).toBeNull();
	});

	it("keeps same-size builds of one version apart, so neither ever loads the other's addon", async () => {
		// What a rebuild routinely produces, and what a shared cache path could not tell apart.
		const filename = "pi_natives.win32-x64.node";
		const buildA = await embeddedFile(filename, "aaaa", "addon from build A");
		const buildB = await embeddedFile(filename, "bbbb", "addon from build B");
		extract(buildA);
		extract(buildB);
		expect(extract(buildA)).toBeNull();
		expect(await readExtracted(buildA)).toBe("addon from build A");
		expect(await readExtracted(buildB)).toBe("addon from build B");
	});

	it("replaces an interrupted extraction instead of trusting it", async () => {
		const file = await embeddedFile("pi_natives.linux-arm64.node", "c0de", "complete addon");
		const targetPath = embeddedAddonPath(testDir, file);
		// A truncated copy at the build's own path, plus a temp file left by a process that died before its rename.
		await Bun.write(targetPath, "complete");
		await Bun.write(`${targetPath}.tmp.1.1`, "complete addon");
		expect(extract(file)).toBe(targetPath);
		expect(await Bun.file(targetPath).text()).toBe("complete addon");
	});

	it("accepts the same build published by another process first", async () => {
		// On Windows the rename fails when a concurrent process already published and loaded the same build.
		const file = await embeddedFile("pi_natives.win32-x64.node", "d00d", "shared addon");
		const targetPath = embeddedAddonPath(testDir, file);
		vi.spyOn(nodeFs, "renameSync").mockImplementation(() => {
			nodeFs.writeFileSync(targetPath, "shared addon");
			throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
		});
		expect(extract(file)).toBeNull();
		expect(await Bun.file(targetPath).text()).toBe("shared addon");
	});

	it("uses an addon already extracted into a version directory it cannot touch, and fails only when extraction is needed", async () => {
		// Read-only natives dir (container image, immutable system) pre-provisioned with this build's addon.
		const present = await embeddedFile("pi_natives.linux-x64.node", "f00d", "provisioned addon");
		const missing = await embeddedFile("pi_natives.linux-x64.node", "beef", "another build's addon");
		extract(present);
		vi.spyOn(nodeFs, "utimesSync").mockImplementation(() => {
			throw Object.assign(new Error(`EROFS: read-only file system, utime '${testDir}'`), { code: "EROFS" });
		});
		expect(extract(present)).toBeNull();
		expect(() => extract(missing)).toThrow("EROFS");
		expect(await fs.exists(embeddedAddonPath(testDir, missing))).toBe(false);
	});

	it("rejects a zstd frame whose size disagrees with the manifest", async () => {
		const file = { ...(await embeddedFile("pi_natives.linux-arm64.node", "e1", "addon")), size: 6 };
		expect(() => extract(file)).toThrow(
			"Embedded addon size mismatch for pi_natives.linux-arm64.node: expected 6, got 5",
		);
		expect(await fs.exists(embeddedAddonPath(testDir, file))).toBe(false);
	});

	it("prunes idle builds' extractions and leaves everything else in the version directory", async () => {
		const current = await embeddedFile("pi_natives.win32-x64.node", "aaaa", "current");
		const older = await embeddedFile("pi_natives.win32-x64.node", "bbbb", "older");
		extract(current);
		extract(older);
		const longAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
		nodeFs.utimesSync(path.dirname(embeddedAddonPath(testDir, older)), longAgo, longAgo);
		// Unhashed files belong to node_modules staging, not to extraction.
		const staged = path.join(testDir, "pi_natives.win32-x64.node");
		await Bun.write(staged, "staged");
		expect(
			pruneStaleEmbeddedAddons({ targetDir: testDir, keepHashes: [current.sha256], inUse: () => false }),
		).toEqual([path.dirname(embeddedAddonPath(testDir, older))]);
		expect(await fs.exists(embeddedAddonPath(testDir, current))).toBe(true);
		expect(await fs.exists(staged)).toBe(true);
	});

	it("keeps both of a build's extractions when it embeds a modern addon beside its x86-64-v2 one", async () => {
		// The fallback was extracted when the modern addon once failed; a later start that loads the modern
		// addon must not reclaim it, nor the modern one when the fallback is what loaded.
		const baseline = await embeddedFile("pi_natives.linux-x64.node", "aaaa", "x86-64-v2");
		const modern = await embeddedFile("pi_natives.linux-x64-modern.node", "aaaa", "x86-64-v3");
		const older = await embeddedFile("pi_natives.linux-x64.node", "bbbb", "older build");
		const longAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
		for (const file of [baseline, modern, older]) {
			extract(file);
			nodeFs.utimesSync(path.dirname(embeddedAddonPath(testDir, file)), longAgo, longAgo);
		}

		const removed = pruneStaleEmbeddedAddons({
			targetDir: testDir,
			keepHashes: [modern.sha256, baseline.sha256],
			inUse: () => false,
		});

		expect(removed).toEqual([path.dirname(embeddedAddonPath(testDir, older))]);
		expect(await readExtracted(baseline)).toBe("x86-64-v2");
		expect(await readExtracted(modern)).toBe("x86-64-v3");
	});

	it("keeps another build's addon while that build is starting, even when it was extracted long ago", async () => {
		// Issue #20438: two builds of one version share the version directory;
		// one build's prune deleted the addon the other was about to dlopen.
		const x = await embeddedFile("pi_natives.darwin-arm64.node", "c506", "build x");
		const y = await embeddedFile("pi_natives.darwin-arm64.node", "22bc", "build y");
		extract(y);
		const longAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
		nodeFs.utimesSync(path.dirname(embeddedAddonPath(testDir, y)), longAgo, longAgo);

		// Build y starts again: its addon is already there, nothing is written.
		expect(extract(y)).toBeNull();
		// Build x loads concurrently and prunes other builds of this version.
		extract(x);
		expect(pruneStaleEmbeddedAddons({ targetDir: testDir, keepHashes: [x.sha256] })).toEqual([]);
		expect(await fs.exists(embeddedAddonPath(testDir, y))).toBe(true);
	});
});
