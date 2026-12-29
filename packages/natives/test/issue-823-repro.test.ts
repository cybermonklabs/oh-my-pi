/**
 * Regression for https://github.com/can1357/oh-my-pi/issues/823.
 *
 * On WSL (and any host where the user moves the standalone binary away from the
 * build-time native artifacts), the compiled `omp` binary fails to load
 * `pi_natives.linux-x64-*.node`. Root cause: the old loader's
 * `isCompiledBinary` detection relied on signals that are unreliable in a Bun
 * standalone binary:
 *   - `process.env.PI_COMPILED` — never set, because `bun build --compile
 *     --define PI_COMPILED=true` substitutes the bare identifier, not
 *     property accesses on `process.env`.
 *   - CommonJS `__filename` bunfs markers — Bun's compiled binaries kept the
 *     original build-host absolute path there, while `import.meta.url` is the
 *     value rewritten to the bunfs URL.
 *
 * When both signals were false, the loader skipped the embedded-addon
 * extraction path and only tried `nativeDir` (the dev machine's checkout) and
 * `execDir`. On WSL with `~/.local/bin/omp` and no sibling `.node` file, this
 * failed with the error reported in the issue.
 *
 * The fix is to make the loader's compiled-binary detection authoritative on
 * the embedded-addon module presence (the embedded-addon stub exports `null`
 * outside of `--compile`, and is regenerated to a populated object during the
 * standalone build), and to expose the candidate-path computation as a pure
 * helper so it can be tested host-agnostically.
 */

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	detectCompiledBinary,
	type EmbeddedAddonFile,
	embeddedAddonPath,
	extractEmbeddedAddon,
	resolveLoaderCandidates,
} from "../native/loader-state.js";

describe("issue 823: standalone-binary native loader path resolution", () => {
	it("detects compiled-binary mode from embedded-addon presence when env and url markers are absent", () => {
		// Mirrors what a Bun standalone binary actually sees on linux-x64 / WSL:
		// - `process.env.PI_COMPILED` is undefined (the build flag does not substitute property accesses).
		// - `import.meta.url` points at `$bunfs` for bundled modules; the old CJS
		//   loader used `__filename`, which is NOT rewritten.
		// The embedded-addon module is the authoritative compiled-mode signal: it is `null` in
		// development (the stub) and a populated object in the standalone build (after
		// `embed:native` runs), and is bundled into the binary by `bun build --compile`.
		expect(
			detectCompiledBinary({
				embeddedAddon: {
					platformTag: "linux-x64",
					version: "14.5.2",
					file: {
						filename: "pi_natives.linux-x64.node",
						size: 1,
						sha256: "0".repeat(64),
						zstdPath: "/$bunfs/root/pi_natives.linux-x64-a1b2c3d4.node.zst",
					},
				},
				env: {},
				importMetaUrl: "/home/u/build-host/packages/natives/native/index.js",
			}),
		).toBe(true);

		// Without an embedded-addon and without env/url markers, we are NOT compiled.
		expect(
			detectCompiledBinary({
				embeddedAddon: null,
				env: {},
				importMetaUrl: "/home/u/dev/packages/natives/native/index.js",
			}),
		).toBe(false);

		// Env override (e.g. user-set PI_COMPILED=1) still wins.
		expect(
			detectCompiledBinary({
				embeddedAddon: null,
				env: { PI_COMPILED: "1" },
				importMetaUrl: "/anywhere",
			}),
		).toBe(true);

		// `import.meta.url` bunfs marker still wins when present.
		expect(
			detectCompiledBinary({
				embeddedAddon: null,
				env: {},
				importMetaUrl: "file:///$bunfs/root/cli",
			}),
		).toBe(true);
	});

	it("places embedded-extracted candidates ahead of build-host candidates for linux-x64 standalone", () => {
		const versionedDir = "/home/u/.omp/natives/14.5.2";
		const userDataDir = "/home/u/.local/bin";
		const nativeDir = "/build-host/packages/natives/native";
		const execDir = "/home/u/.local/bin";
		const candidates = resolveLoaderCandidates({
			addonFilename: "pi_natives.linux-x64.node",
			isCompiledBinary: true,
			nativeDir,
			execDir,
			versionedDir,
			userDataDir,
		});

		const versionedAddon = path.join(versionedDir, "pi_natives.linux-x64.node");
		const userDataAddon = path.join(userDataDir, "pi_natives.linux-x64.node");
		const buildHostAddon = path.join(nativeDir, "pi_natives.linux-x64.node");

		// Versioned cache and user-data dir candidates must exist for compiled binaries —
		// these are where the embedded-addon extraction lands (~/.omp/natives/<v>) and where
		// `omp update` writes the standalone binary on linux (~/.local/bin).
		expect(candidates).toContain(versionedAddon);
		expect(candidates).toContain(userDataAddon);

		// Order matters: embedded-extracted destinations must be probed before the
		// (potentially-missing) build-host nativeDir path from the bundled module location.
		expect(candidates.indexOf(versionedAddon)).toBeLessThan(candidates.indexOf(buildHostAddon));
	});

	it("prefers platform leaf package candidates ahead of core nativeDir candidates on npm installs", () => {
		const leafPackageDir = "/app/node_modules/@oh-my-pi/pi-natives-linux-x64";
		const nativeDir = "/app/node_modules/@oh-my-pi/pi-natives/native";
		const candidates = resolveLoaderCandidates({
			addonFilename: "pi_natives.linux-x64.node",
			isCompiledBinary: false,
			leafPackageDir,
			nativeDir,
			execDir: "/app/node_modules/.bin",
			versionedDir: "/home/u/.omp/natives/15.5.15",
			userDataDir: "/home/u/.local/bin",
		});

		const leafAddon = path.join(leafPackageDir, "pi_natives.linux-x64.node");
		const coreAddon = path.join(nativeDir, "pi_natives.linux-x64.node");
		expect(candidates).toContain(leafAddon);
		expect(candidates.indexOf(leafAddon)).toBeLessThan(candidates.indexOf(coreAddon));
	});

	it("keeps Windows staging ahead of leaf package and core nativeDir candidates", () => {
		const versionedDir = "/home/u/.omp/natives/15.5.15";
		const leafPackageDir = "/app/node_modules/@oh-my-pi/pi-natives-win32-x64";
		const nativeDir = "/app/node_modules/@oh-my-pi/pi-natives/native";
		const candidates = resolveLoaderCandidates({
			addonFilename: "pi_natives.win32-x64.node",
			isCompiledBinary: false,
			stageFromNodeModules: true,
			leafPackageDir,
			nativeDir,
			execDir: "/app/node_modules/.bin",
			versionedDir,
			userDataDir: "/home/u/AppData/Local/omp",
		});

		const stagedAddon = path.join(versionedDir, "pi_natives.win32-x64.node");
		const leafAddon = path.join(leafPackageDir, "pi_natives.win32-x64.node");
		const coreAddon = path.join(nativeDir, "pi_natives.win32-x64.node");
		expect(candidates.indexOf(stagedAddon)).toBeLessThan(candidates.indexOf(leafAddon));
		expect(candidates.indexOf(leafAddon)).toBeLessThan(candidates.indexOf(coreAddon));
	});

	it("keeps the development candidate list unchanged when no leaf package is installed", () => {
		const nativeDir = "/repo/packages/natives/native";
		const execDir = "/usr/bin";
		const addonFilename = "pi_natives.linux-x64.node";
		const candidates = resolveLoaderCandidates({
			addonFilename,
			isCompiledBinary: false,
			nativeDir,
			execDir,
			versionedDir: "/home/u/.omp/natives/15.5.15",
			userDataDir: "/home/u/.local/bin",
		});

		expect(candidates).toEqual([path.join(nativeDir, addonFilename), path.join(execDir, addonFilename)]);
	});

	it("extracts the bundled native addon from its zstd frame and skips its current copy", async () => {
		const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-zstd-"));
		try {
			const content = Buffer.from("native addon");
			const filename = "pi_natives.linux-x64.node";
			const zstdPath = path.join(testDir, `${filename}.zst`);
			await Bun.write(zstdPath, Bun.zstdCompressSync(content));
			const file: EmbeddedAddonFile = {
				filename,
				size: content.length,
				sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
				zstdPath,
			};
			const targetDir = path.join(testDir, "cache");
			const written = extractEmbeddedAddon({ file, targetDir });
			expect(written).toBe(embeddedAddonPath(targetDir, file));
			expect(await fs.readFile(written!, "utf8")).toBe("native addon");
			expect(extractEmbeddedAddon({ file, targetDir })).toBeNull();
		} finally {
			await fs.rm(testDir, { recursive: true, force: true });
		}
	});

	it("rejects a zstd frame whose size disagrees with the manifest", async () => {
		const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-zstd-"));
		try {
			const zstdPath = path.join(testDir, "pi_natives.linux-arm64.node.zst");
			await Bun.write(zstdPath, Bun.zstdCompressSync(Buffer.from("addon")));
			const file: EmbeddedAddonFile = {
				filename: "pi_natives.linux-arm64.node",
				size: 6,
				sha256: new Bun.CryptoHasher("sha256").update("addon").digest("hex"),
				zstdPath,
			};

			expect(() => extractEmbeddedAddon({ file, targetDir: testDir })).toThrow(
				"Embedded addon size mismatch for pi_natives.linux-arm64.node: expected 6, got 5",
			);
			expect(await fs.exists(embeddedAddonPath(testDir, file))).toBe(false);
		} finally {
			await fs.rm(testDir, { recursive: true, force: true });
		}
	});
});
