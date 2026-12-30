import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	cpuinfoHasAvx2,
	detectCompiledBinary,
	type EmbeddedAddon,
	type EmbeddedAddonFile,
	resolveLoaderCandidates,
	resolveRuntimeCandidates,
	selectCpuVariant,
	selectEmbeddedAddonFiles,
} from "../native/loader-state.js";
import { useTempDirs } from "./helpers/tnatives1";

const VERSION = "19.0.1";
const TAG = `${process.platform}-${process.arch}`;
const LEAF_PACKAGE = `@oh-my-pi/pi-natives-${TAG}`;
const ADDON = `pi_natives.${TAG}.node`;
const tempDir = useTempDirs();

describe("native loader candidate resolution", () => {
	// A standalone binary sees no `PI_COMPILED` (`--define` skips property accesses) and keeps build-host
	// `__filename`s, so the embedded-addon module (a `null` stub outside `--compile`) is the authoritative signal.
	it.each([
		[
			"a populated embedded addon without env or url markers",
			{
				embeddedAddon: {
					platformTag: "linux-x64",
					version: "14.5.2",
					file: {
						filename: "pi_natives.linux-x64.node",
						size: 1,
						sha256: "1".padStart(64, "0"),
						zstdPath: "/$bunfs/root/pi_natives.linux-x64-a1b2c3d4.node.zst",
					},
				},
				env: {},
				importMetaUrl: "/home/u/build-host/packages/natives/native/index.js",
			},
			true,
		],
		[
			"no markers at all",
			{ embeddedAddon: null, env: {}, importMetaUrl: "/home/u/dev/packages/natives/native/index.js" },
			false,
		],
		[
			"a PI_COMPILED=1 override",
			{ embeddedAddon: null, env: { PI_COMPILED: "1" }, importMetaUrl: "/anywhere" },
			true,
		],
		["a bunfs import.meta.url", { embeddedAddon: null, env: {}, importMetaUrl: "file:///$bunfs/root/cli" }, true],
	])("detects compiled-binary mode from %s", (_label, input, compiled) => {
		expect(detectCompiledBinary(input)).toBe(compiled);
	});

	it("places embedded-extracted candidates ahead of build-host candidates for linux-x64 standalone", () => {
		const versionedDir = "/home/u/.omp/natives/14.5.2";
		const userDataDir = "/home/u/.local/bin";
		const nativeDir = "/build-host/packages/natives/native";
		const candidates = resolveLoaderCandidates({
			addonFilename: "pi_natives.linux-x64.node",
			isCompiledBinary: true,
			nativeDir,
			execDir: userDataDir,
			versionedDir,
			userDataDir,
		});
		// Extraction lands in ~/.omp/natives/<v>; `omp update` writes the binary to ~/.local/bin on linux.
		expect(candidates).toEqual(
			[versionedDir, userDataDir, nativeDir].map(dir => path.join(dir, "pi_natives.linux-x64.node")),
		);
	});

	it("prefers the platform leaf package, if installed, ahead of core nativeDir candidates", () => {
		const leafPackageDir = "/app/node_modules/@oh-my-pi/pi-natives-linux-x64";
		const nativeDir = "/app/node_modules/@oh-my-pi/pi-natives/native";
		const execDir = "/app/node_modules/.bin";
		const addonFilename = "pi_natives.linux-x64.node";
		const resolve = (leaf?: string) =>
			resolveLoaderCandidates({
				addonFilename,
				isCompiledBinary: false,
				leafPackageDir: leaf,
				nativeDir,
				execDir,
				versionedDir: "/home/u/.omp/natives/15.5.15",
				userDataDir: "/home/u/.local/bin",
			});

		expect(resolve(leafPackageDir)).toEqual(
			[leafPackageDir, nativeDir, execDir].map(dir => path.join(dir, addonFilename)),
		);
		expect(resolve()).toEqual([nativeDir, execDir].map(dir => path.join(dir, addonFilename)));
	});

	it("never probes the shared version-directory paths when the binary embeds its own addon", () => {
		// A file there may come from any build of this version and passes the release-version check.
		const versionedDir = "/home/u/.omp/natives/18.20.2";
		const userData = "/home/u/.local/bin/pi_natives.linux-x64.node";
		const candidates = [path.join(versionedDir, "pi_natives.linux-x64.node"), userData];
		const own = path.join(versionedDir, "embedded-aaaa", "pi_natives.linux-x64.node");
		const modern = path.join(versionedDir, "embedded-bbbb", "pi_natives.linux-x64-modern.node");
		const resolve = (hasEmbedded: boolean, embedded: string[]) =>
			resolveRuntimeCandidates({ candidates, versionedDir, hasEmbedded, embedded, staged: null });

		expect(resolve(true, [own])).toEqual([own, userData]);
		// A modern addon's x86-64-v2 fallback comes after it and before any other location.
		expect(resolve(true, [modern, own])).toEqual([modern, own, userData]);
		// Extraction failed: only non-cache locations remain.
		expect(resolve(true, [])).toEqual([userData]);
		// Without an embedded addon the version directory is still a valid source.
		expect(resolve(false, [])).toEqual(candidates);
	});
});

/**
 * Only the linux-x64 release binary embeds two addons: an x86-64-v3 ("modern") one, which needs AVX2, and the
 * x86-64-v2 `file`. Its loader reads the CPU's flags in the first context that loads the addon; the child processes
 * it starts inherit that verdict through a private env key, and its worker threads through worker environment data,
 * which a worker keeps when it is given an environment of its own. `PI_NATIVE_VARIANT` wins over the cache and the
 * CPU and is never cached.
 */
describe("the CPU variant a binary with a modern addon loads", () => {
	const CACHE_KEY = "__PI_NATIVE_VARIANT_CACHE";
	const addon = (filename: string): EmbeddedAddonFile => ({
		filename,
		size: 1,
		sha256: "1".padStart(64, "0"),
		zstdPath: `/$bunfs/root/${filename}.zst`,
	});
	const modernFile = addon("pi_natives.linux-x64-modern.node");
	const linuxX64: EmbeddedAddon = {
		platformTag: "linux-x64",
		version: VERSION,
		file: addon("pi_natives.linux-x64.node"),
		modern: modernFile,
	};
	// Two processors of /proc/cpuinfo, trimmed: Haswell and later list avx2; Sandy Bridge lists avx alone.
	const cpuinfo = (flags: string) =>
		`processor\t: 0\nvendor_id\t: GenuineIntel\nflags\t\t: ${flags}\n\nprocessor\t: 1\nvendor_id\t: GenuineIntel\nflags\t\t: ${flags}\n`;
	const withAvx2 = cpuinfo("fpu sse4_2 popcnt avx f16c avx2 bmi1 bmi2 fma movbe");
	const withoutAvx2 = cpuinfo("fpu sse4_2 popcnt avx");

	it("chooses the modern addon, with the x86-64-v2 one as its fallback, when /proc/cpuinfo lists avx2", () => {
		const result = selectCpuVariant({
			arch: "x64",
			override: undefined,
			env: {},
			detectAvx2: () => cpuinfoHasAvx2(withAvx2),
		});

		expect(result).toEqual({ variant: "modern", source: "detect", cacheEnvKey: CACHE_KEY, cacheEnvValue: "modern" });
		expect(selectEmbeddedAddonFiles({ embeddedAddon: linuxX64, variant: result.variant })).toEqual({
			primary: modernFile,
			fallback: linuxX64.file,
		});
	});

	it("chooses the x86-64-v2 addon alone when /proc/cpuinfo lists no avx2", () => {
		const result = selectCpuVariant({
			arch: "x64",
			override: undefined,
			env: {},
			detectAvx2: () => cpuinfoHasAvx2(withoutAvx2),
		});

		expect(result).toEqual({
			variant: "baseline",
			source: "detect",
			cacheEnvKey: CACHE_KEY,
			cacheEnvValue: "baseline",
		});
		expect(selectEmbeddedAddonFiles({ embeddedAddon: linuxX64, variant: result.variant })).toEqual({
			primary: linuxX64.file,
			fallback: null,
		});
	});

	it("lets PI_NATIVE_VARIANT=baseline win over a /proc/cpuinfo that lists avx2", () => {
		let read = false;
		const result = selectCpuVariant({
			arch: "x64",
			override: "baseline",
			env: {},
			detectAvx2: () => {
				read = true;
				return cpuinfoHasAvx2(withAvx2);
			},
		});

		expect(result).toEqual({ variant: "baseline", source: "override" });
		expect(read).toBe(false);
		expect(selectEmbeddedAddonFiles({ embeddedAddon: linuxX64, variant: result.variant }).primary).toBe(
			linuxX64.file,
		);
	});

	it("takes the variant of the thread that started it over its own PI_NATIVE_VARIANT, cached verdict and CPU", () => {
		let reads = 0;
		const result = selectCpuVariant({
			arch: "x64",
			inherited: "baseline",
			override: "modern",
			env: { [CACHE_KEY]: "modern" },
			detectAvx2: () => {
				reads++;
				return true;
			},
		});

		// A worker given an environment of its own would otherwise load the other addon into the same process.
		expect(result).toEqual({ variant: "baseline", source: "thread" });
		expect(reads).toBe(0);
		expect(
			selectCpuVariant({ arch: "x64", inherited: "garbage", override: "modern", env: {}, detectAvx2: () => false }),
		).toEqual({ variant: "modern", source: "override" });
	});

	it("loads the one addon of a binary that embeds no modern addon, whatever the variant", () => {
		// A one-addon linux-x64 build, and every darwin, win32 and arm64 binary.
		const oneAddon: EmbeddedAddon = { platformTag: "linux-x64", version: VERSION, file: linuxX64.file };
		for (const variant of ["modern", "baseline", null] as const) {
			expect(selectEmbeddedAddonFiles({ embeddedAddon: oneAddon, variant })).toEqual({
				primary: oneAddon.file,
				fallback: null,
			});
		}
	});

	it.each([
		// A child process whose own detection would fail loads the addon its parent chose.
		["takes a cached verdict without reading the CPU", null, "modern", false, "modern", "cache", false],
		// The user may set the override per invocation; children evaluate it themselves.
		[
			"takes PI_NATIVE_VARIANT over a cached verdict, and caches nothing",
			"baseline",
			"modern",
			true,
			"baseline",
			"override",
			false,
		],
		[
			"ignores a PI_NATIVE_VARIANT and a cached verdict it does not know",
			"garbage",
			"also-garbage",
			true,
			"modern",
			"detect",
			true,
		],
	] as const)("%s", (_label, override, cached, avx2, variant, source, caches) => {
		let reads = 0;
		const result = selectCpuVariant({
			arch: "x64",
			override,
			env: { [CACHE_KEY]: cached },
			detectAvx2: () => {
				reads++;
				return avx2;
			},
		});

		expect(result).toMatchObject({ variant, source });
		expect(result.cacheEnvKey).toBe(caches ? CACHE_KEY : undefined);
		expect(result.cacheEnvValue).toBe(caches ? variant : undefined);
		expect(reads).toBe(source === "detect" ? 1 : 0);
	});

	it("has no variant on another architecture, and caches none", () => {
		for (const arch of ["arm64", "ia32"]) {
			const result = selectCpuVariant({ arch, override: "modern", env: {}, detectAvx2: () => true });
			expect(result).toEqual({ variant: null, source: "non-x64" });
		}
	});
});

/**
 * A release run from bun's install cache has no `node_modules` segment; its leaf is a version-pinned sibling:
 *   <cache>/@oh-my-pi/pi-natives@<ver>@@@1/        core, manifest declares the leaf
 *   <cache>/@oh-my-pi/pi-natives-<tag>@<ver>@@@1/  leaf, holds the addon
 * Each layout imports its own loader copy, so `import.meta.url` is the layout's path.
 */
describe("platform leaf beside a bun-cache copy of the core package", () => {
	/** Lays out a core package at `coreDir` and a leaf at `leafDir`; returns the addon paths its loader lists. */
	async function candidatesFor(coreDir: string, leafDir: string, declaresLeaf: boolean): Promise<string[]> {
		const native = path.join(coreDir, "native");
		fs.mkdirSync(native, { recursive: true });
		const manifest = { name: "@oh-my-pi/pi-natives", version: VERSION };
		const optional = declaresLeaf ? { optionalDependencies: { [LEAF_PACKAGE]: VERSION } } : {};
		fs.writeFileSync(path.join(coreDir, "package.json"), JSON.stringify({ ...manifest, ...optional }));
<<<<<<< HEAD
		for (const file of ["loader-state.js", "embedded-addon.js", "version-sentinel.js", "wasm.js"]) {
||||||| 571236a1085b
		for (const file of ["loader-state.js", "embedded-addon.js", "version-sentinel.js"]) {
=======
		for (const file of [
			"loader-state.js",
			"embedded-addon.js",
			"version-sentinel.js",
			"natives-dir.js",
			"regular-file.js",
			"workspace-sources.js",
		]) {
>>>>>>> 899836acd5f0
			fs.copyFileSync(path.join(import.meta.dir, "..", "native", file), path.join(native, file));
		}
		// loader-state.js imports wasm.js, whose @emnapi dependencies resolve
		// from the workspace node_modules rather than this temp package copy.
		fs.symlinkSync(
			path.join(import.meta.dir, "../../..", "node_modules"),
			path.join(coreDir, "node_modules"),
			process.platform === "win32" ? "junction" : "dir",
		);
		fs.mkdirSync(leafDir, { recursive: true });
		// `require.resolve` finds a package only through its package.json, as for an installed leaf.
		fs.writeFileSync(path.join(leafDir, "package.json"), JSON.stringify({ name: LEAF_PACKAGE, version: VERSION }));
		fs.writeFileSync(path.join(leafDir, ADDON), "");
		// Dynamic: each layout's loader copy is the module under test.
		const { initLoaderContext } = await import(path.join(native, "loader-state.js"));
		return initLoaderContext().candidates;
	}

	it.each([
		["lists the leaf's addon", `pi-natives-${TAG}@${VERSION}@@@1`, true],
		["ignores a foreign-version sibling", `pi-natives-${TAG}@18.9.0@@@1`, false],
	])("%s", async (_label, leafName, listed) => {
		const scope = path.join(fs.realpathSync(tempDir("natives-leaf-layout-")), "@oh-my-pi");
		const leaf = path.join(scope, leafName);
		const candidates = await candidatesFor(path.join(scope, `pi-natives@${VERSION}@@@1`), leaf, true);
		expect(candidates.includes(path.join(leaf, ADDON))).toBe(listed);
	});

	it("still skips the leaf for a checkout, whose manifest declares none", async () => {
		const root = fs.realpathSync(tempDir("natives-leaf-layout-"));
		const leaf = path.join(root, "checkout", "node_modules", LEAF_PACKAGE);
		const candidates = await candidatesFor(path.join(root, "checkout", "packages", "natives"), leaf, false);
		expect(candidates).not.toContain(path.join(leaf, ADDON));
	});
});
