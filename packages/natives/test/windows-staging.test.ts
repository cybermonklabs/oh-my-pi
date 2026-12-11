/**
 * Windows installs stage a leaf addon into its build-digest cache, so running
 * sessions do not lock the package-manager copy or load another install's bytes.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	__setAddonFileIoForTests,
	cleanupStaleNativeVersions,
	initLoaderContext,
	maybeStageNodeModulesAddon,
	nativeCacheHolders,
	prepareNativeVersionDir,
	resolveLoaderCandidates,
	shouldStageNodeModulesAddon,
} from "../native/loader-state.js";
import { __resetNativesDirForTests, __saveNativesDirForTests } from "../native/natives-dir.js";
import packageJson from "../package.json" with { type: "json" };
import { generateNpmPackages } from "../scripts/gen-npm-packages";
import { useTempDirs } from "./helpers/tnatives1";
import { durableWriteCalls, recordingFs } from "./recording-fs";

const winNodeModulesNativeDir = "C:\\Users\\Admin\\node_modules\\@oh-my-pi\\pi-natives\\native";
const tempDir = useTempDirs();

describe("windows native addon staging", () => {
	it.each([
		["a Windows node_modules install", "win32", false, winNodeModulesNativeDir, true],
		// Rebuilds would be shadowed by a stale cache copy.
		["Windows workspace dev", "win32", false, "C:\\Users\\Admin\\dev\\oh-my-pi\\packages\\natives\\native", false],
		// The embedded-addon extractor already populates versionedDir.
		["a Windows compiled binary", "win32", true, winNodeModulesNativeDir, false],
		// bun's atomic rename works elsewhere.
		["linux", "linux", false, "/home/u/proj/node_modules/@oh-my-pi/pi-natives/native", false],
		["darwin", "darwin", false, "/home/u/proj/node_modules/@oh-my-pi/pi-natives/native", false],
	] as const)("staging for %s: %p", (_label, platform, isCompiledBinary, nativeDir, stage) => {
		expect(shouldStageNodeModulesAddon({ platform, isCompiledBinary, nativeDir })).toBe(stage);
	});

	it("probes staged candidates first, then the leaf package, then core nativeDir, never user data", () => {
		const versionedDir = "C:\\Users\\Admin\\.omp\\natives\\15.0.1";
		const userDataDir = "C:\\Users\\Admin\\AppData\\Local\\omp";
		const leafPackageDir = "C:\\Users\\Admin\\node_modules\\@oh-my-pi\\pi-natives-win32-x64";
		const execDir = "C:\\Users\\Admin\\node_modules\\.bin";
		const resolve = (leaf?: string) =>
			resolveLoaderCandidates({
				addonFilename: "pi_natives.win32-x64.node",
				isCompiledBinary: false,
				stageFromNodeModules: true,
				leafPackageDir: leaf,
				nativeDir: winNodeModulesNativeDir,
				execDir,
				versionedDir,
				userDataDir,
			});
		const addon = (dir: string) => path.join(dir, "pi_natives.win32-x64.node");

		// User data is reserved for compiled binaries; npm installs never hold the addon there.
		expect(resolve()).toEqual([versionedDir, winNodeModulesNativeDir, execDir].map(addon));
		expect(resolve(leafPackageDir)).toEqual(
			[versionedDir, leafPackageDir, winNodeModulesNativeDir, execDir].map(addon),
		);
	});

	it("classifies only Windows node_modules paths case-insensitively", () => {
		const leafPackageDir = "/tmp/node_modules/@oh-my-pi/pi-natives-darwin-arm64";
		const uppercaseNativeDir = "/tmp/NODE_MODULES/@oh-my-pi/pi-natives/native";
		const context = (platform: string, nativeDir: string) =>
			initLoaderContext({ platform, isCompiledBinary: false, nativeDir, leafPackageDir });
		const workspace = context("linux", "/tmp/oh-my-pi/packages/natives/native");
		const installed = context("linux", "/tmp/node_modules/@oh-my-pi/pi-natives/native");
		const uppercaseWorkspace = context("linux", uppercaseNativeDir);
		const uppercaseWindowsInstall = context("win32", uppercaseNativeDir);
		const leafCandidate = path.join(leafPackageDir, installed.addonFilename);

		expect(workspace).toMatchObject({ isWorkspaceLoad: true, leafPackageDir: null });
		expect(workspace.candidates).not.toContain(leafCandidate);
		expect(installed).toMatchObject({ isWorkspaceLoad: false, leafPackageDir });
		expect(installed.candidates[0]).toBe(leafCandidate);
		expect(uppercaseWorkspace).toMatchObject({ isWorkspaceLoad: true, leafPackageDir: null });
		expect(uppercaseWorkspace.candidates[0]).toBe(path.join(uppercaseNativeDir, uppercaseWorkspace.addonFilename));
		expect(uppercaseWindowsInstall).toMatchObject({
			isWorkspaceLoad: false,
			leafPackageDir,
			// No on-disk leaf manifest: loading stays at the installed package.
			stageFromNodeModules: false,
		});
		expect(uppercaseWindowsInstall.candidates).toContain(
			path.join(leafPackageDir, uppercaseWindowsInstall.addonFilename),
		);
	});
});

it("removes idle version directories after the current native version loads", async () => {
	const nativesDir = tempDir("omp-natives-cache-");
	const futureVersion = `${Number.parseInt(packageJson.version, 10) + 1}.0.0`;
	const [staleVersion, freshVersion] = ["15.10.11", "15.10.12"];
	for (const dir of [staleVersion, freshVersion, packageJson.version, futureVersion, "not-a-version"]) {
		await fs.mkdir(path.join(nativesDir, dir));
	}
	await Bun.write(path.join(nativesDir, "README.txt"), "not a version directory");
	await fs.utimes(path.join(nativesDir, staleVersion), new Date(0), new Date(0));
	await fs.utimes(path.join(nativesDir, freshVersion), new Date(0), new Date(0));
	prepareNativeVersionDir(path.join(nativesDir, freshVersion));

	const removed = cleanupStaleNativeVersions({
		nativesDir,
		currentDir: path.join(nativesDir, packageJson.version),
		inUse: () => false,
	});

	expect(removed.map(filePath => path.basename(filePath))).toEqual([staleVersion]);
	expect((await fs.readdir(nativesDir)).sort()).toEqual(
		["README.txt", freshVersion, packageJson.version, futureVersion, "not-a-version"].sort(),
	);
});

it("keeps an in-use older release and skips probing it again within the grace period", async () => {
	const nativesDir = tempDir("omp-natives-cache-");
	const versionDir = path.join(nativesDir, "19.4.1");
	await fs.mkdir(versionDir);
	await fs.utimes(versionDir, 0, 0);
	const input = { nativesDir, currentDir: path.join(nativesDir, "19.4.2") };

	expect(cleanupStaleNativeVersions({ ...input, inUse: () => true })).toEqual([]);
	const probed: string[] = [];
	const idle = (dir: string) => {
		probed.push(dir);
		return false;
	};
	expect(cleanupStaleNativeVersions({ ...input, inUse: idle })).toEqual([]);
	expect(probed).toEqual([]);

	await fs.utimes(versionDir, 0, 0);
	expect(cleanupStaleNativeVersions({ ...input, inUse: idle })).toEqual([versionDir]);
	expect(probed).toHaveLength(2);
	expect(probed[0]).toBe(versionDir);
	expect(path.basename(probed[1])).toMatch(/^\.19\.4\.1\.removing\./);
});

it.skipIf(process.platform === "win32")("reports the process mapping a cache file until it exits", async () => {
	const versionDir = path.join(tempDir("omp-natives-cache-"), "19.4.1");
	const addon = path.join(versionDir, "embedded-a", `pi_natives.${process.platform}-${process.arch}.node`);
	await Bun.write(addon, "native addon");
	const holder = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`import { openSync } from "node:fs";
				const file = process.argv[1];
				const mapping = Bun.mmap(file, { shared: false });
				// Darwin's lsof can see open descriptors even for a non-image mmap.
				if (process.platform === "darwin") openSync(file);
				console.log("mapped:", mapping[0]);
				await Bun.stdin.text();
				console.log(mapping[0]);`,
			addon,
		],
		{ stdin: "pipe", stdout: "pipe" },
	);
	const output = holder.stdout.getReader();
	try {
		expect(new TextDecoder().decode((await output.read()).value)).toContain("mapped: 110");
		expect(nativeCacheHolders(versionDir).holders).toContain(holder.pid);
	} finally {
		holder.kill();
		await holder.exited;
		output.releaseLock();
	}
	expect(nativeCacheHolders(versionDir).holders).not.toContain(holder.pid);
});

describe("windows staging into the leaf package's digest directory", () => {
	const ENV_KEYS = ["PI_NATIVES_DIR"] as const;
	const tag = `win32-${process.arch}`;
	const leafAddonFilenames = [`pi_natives.${tag}.node`];
	let saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
	let root = "";
	let nativesDir = "";
	let restoreNatives: () => void;

	beforeEach(async () => {
		restoreNatives = __saveNativesDirForTests();
		saved = {};
		for (const key of ENV_KEYS) if (process.env[key] !== undefined) saved[key] = process.env[key];
		root = tempDir("pi-natives-staging-");
		nativesDir = path.join(root, "natives");
		process.env.PI_NATIVES_DIR = nativesDir;
		// One natives directory per process: resolve it again from this test's environment.
		__resetNativesDirForTests();
	});

	afterEach(async () => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
		restoreNatives();
		await fs.rm(root, { recursive: true, force: true });
	});

	/** Generate a leaf package, as a release does, holding addons whose bytes name `install`. */
	async function leafPackage(install: string) {
		const packageDir = path.join(root, `package-${install}`);
		await Bun.write(path.join(packageDir, "package.json"), JSON.stringify({ version: packageJson.version }));
		await Bun.write(path.join(packageDir, "LICENSE"), "MIT\n");
		await Bun.write(path.join(packageDir, "THIRD-PARTY-NOTICES.txt"), "Notices\n");
		const addons = new Map(leafAddonFilenames.map(filename => [filename, `install ${install} ${filename}`]));
		for (const [filename, bytes] of addons) await Bun.write(path.join(packageDir, "native", filename), bytes);
		const [leaf] = await generateNpmPackages({ packageDir, tags: [tag] });
		const digest: string = (await Bun.file(path.join(leaf.dir, "package.json")).json()).nativeAddons.digest;
		return {
			leafDir: leaf.dir,
			addons,
			stagedDir: path.join(nativesDir, `${packageJson.version}-${digest.slice(0, 12)}`),
		};
	}

	function windowsInstall(leafPackageDir: string) {
		return initLoaderContext({
			platform: "win32",
			isCompiledBinary: false,
			nativeDir: path.join(root, "NODE_MODULES/@oh-my-pi/pi-natives/native"),
			leafPackageDir,
		});
	}

	it("stages into its own digest directory and never loads another install's copy", async () => {
		const install = await leafPackage("A");
		const ctx = windowsInstall(install.leafDir);
		const first = ctx.addonFilename;
		// Another install of this release, of the same size: where the loader staged before
		// build digests, and in that install's own digest directory.
		const other = install.addons.get(first)!.replace("install A", "install B");
		await Bun.write(path.join(nativesDir, packageJson.version, first), other);
		await Bun.write(path.join(nativesDir, `${packageJson.version}-bbbbbbbbbbbb`, first), other);
		const errors: string[] = [];

		const staged = maybeStageNodeModulesAddon(ctx, errors);

		expect(errors).toEqual([]);
		expect(staged).toBe(path.join(install.stagedDir, first));
		expect(ctx.candidates[0]).toBe(staged!);
		expect(await Bun.file(staged!).text()).toBe(install.addons.get(first)!);
	});

	it("replaces a truncated copy in its own digest directory", async () => {
		const install = await leafPackage("A");
		const ctx = windowsInstall(install.leafDir);
		const first = ctx.addonFilename;
		await Bun.write(path.join(install.stagedDir, first), install.addons.get(first)!.slice(0, 5));

		const staged = maybeStageNodeModulesAddon(ctx, []);

		expect(await Bun.file(staged!).text()).toBe(install.addons.get(first)!);
	});

	it("reuses its staged copy and marks the directory used", async () => {
		const install = await leafPackage("A");
		const ctx = windowsInstall(install.leafDir);
		const staged = maybeStageNodeModulesAddon(ctx, [])!;
		const { ino } = await fs.stat(staged);
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
		await fs.utimes(install.stagedDir, twoDaysAgo, twoDaysAgo);

		expect(maybeStageNodeModulesAddon(ctx, [])).toBe(staged);

		expect((await fs.stat(staged)).ino).toBe(ino);
		expect(Date.now() - (await fs.stat(install.stagedDir)).mtimeMs).toBeLessThan(60_000);
	});

	it("stages nothing from a leaf package that records no addons", async () => {
		const install = await leafPackage("A");
		const manifestPath = path.join(install.leafDir, "package.json");
		const { nativeAddons: _, ...manifest } = await Bun.file(manifestPath).json();
		await Bun.write(manifestPath, JSON.stringify(manifest));
		const ctx = windowsInstall(install.leafDir);

		expect(ctx.stageFromNodeModules).toBe(false);
		expect(maybeStageNodeModulesAddon(ctx, [])).toBeNull();
		expect(ctx.candidates.filter(candidate => candidate.startsWith(nativesDir))).toEqual([]);
		expect(await fs.exists(nativesDir)).toBe(false);
	});

	it.each([
		["a null entry", [null]],
		["an entry without a SHA-256", [{ filename: "pi_natives.win32-x64-modern.node", size: 1 }]],
		["an entry with a fractional size", [{ filename: "x.node", size: 1.5, sha256: "0".repeat(64) }]],
		["a files list that is no list", { filename: "x.node" }],
	])("stages nothing, and never throws, from a leaf whose addon list has %s", async (_label, files) => {
		const install = await leafPackage("A");
		const manifestPath = path.join(install.leafDir, "package.json");
		const manifest = await Bun.file(manifestPath).json();
		await Bun.write(manifestPath, JSON.stringify({ ...manifest, nativeAddons: { ...manifest.nativeAddons, files } }));
		const ctx = windowsInstall(install.leafDir);
		const errors: string[] = [];

		const staged = maybeStageNodeModulesAddon(ctx, errors);

		expect(staged).toBeNull();
		expect(ctx.stageFromNodeModules).toBe(false);
		expect(errors).toEqual([]);
		expect(await fs.exists(nativesDir)).toBe(false);
	});

	it("syncs each staged addon before renaming it into place, and its directory after", async () => {
		const install = await leafPackage("A");
		const ctx = windowsInstall(install.leafDir);
		const { io, calls } = recordingFs();

		__setAddonFileIoForTests(io);
		try {
			maybeStageNodeModulesAddon(ctx, []);
		} finally {
			__setAddonFileIoForTests(undefined);
		}

		const staged = [ctx.addonFilename].filter(filename => install.addons.has(filename));
		expect(staged.length).toBeGreaterThan(0);
		expect(calls).toEqual(
			staged.flatMap(filename => durableWriteCalls(path.join(install.stagedDir, filename), install.stagedDir)),
		);
	});
});
