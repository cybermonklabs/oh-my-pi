#!/usr/bin/env bun

import type { BunPlugin } from "bun";
import * as path from "node:path";
import { type CodingAgentCompileOptions, compileCodingAgent, releaseBuildVersion } from "./compile-binary";

const packageDir = path.join(import.meta.dir, "..");
const repoRoot = path.join(packageDir, "..", "..");

/** Binary cross-compilation settings selected by `CROSS_TARGET`. */
export interface CrossBuild {
	readonly id: string;
	readonly platform: string;
	readonly arch: string;
	readonly target: Bun.Build.CompileTarget;
}

/** Resolves a CROSS_TARGET value to the Bun compile target used by local binary builds. */
function resolveCrossBuild(value: string | undefined): CrossBuild | null {
	switch (value) {
		case undefined:
		case "":
			return null;
		case "darwin-arm64":
			return { id: value, platform: "darwin", arch: "arm64", target: "bun-darwin-arm64" };
		case "darwin-x64":
			return { id: value, platform: "darwin", arch: "x64", target: "bun-darwin-x64" };
		case "linux-arm64":
			return { id: value, platform: "linux", arch: "arm64", target: "bun-linux-arm64" };
		case "linux-x64":
			return { id: value, platform: "linux", arch: "x64", target: "bun-linux-x64-baseline" };
		case "win32-x64":
		case "windows-x64":
			return { id: value, platform: "win32", arch: "x64", target: "bun-windows-x64-baseline" };
		case "win32-arm64":
		case "windows-arm64":
			return { id: value, platform: "win32", arch: "arm64", target: "bun-windows-arm64" };
		default:
			throw new Error(`Unsupported CROSS_TARGET: ${value}`);
	}
}

async function runCommand(command: string[]): Promise<void> {
	const proc = Bun.spawn(command, {
		cwd: packageDir,
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`Command failed with exit code ${exitCode}: ${command.join(" ")}`);
	}
}

/**
 * What `bun run build`, and so the Nix package, compiles, read from `env`: the host binary or `CROSS_TARGET`'s,
 * named by `OMP_BUILD_VERSION` as a release binary is. `OMP_SESSION_STORE_FAULT` names a SQL session store fault
 * for a staging test image (src/session/sql-store-fault.ts); the compile refuses it in a release build.
 */
export function localCompileOptions(
	env: Readonly<Record<string, string | undefined>> = Bun.env,
): CodingAgentCompileOptions {
	const crossBuild = resolveCrossBuild(env.CROSS_TARGET);
	return {
		repoRoot,
		entrypoint: path.join(packageDir, "src", "cli.ts"),
		outfile: path.join(packageDir, "dist", crossBuild ? `omp-${crossBuild.id}` : "omp"),
		native: crossBuild ?? { platform: process.platform, arch: process.arch },
		target: crossBuild?.target,
		executablePath: env.BUN_COMPILE_EXECUTABLE_PATH || undefined,
		// Signed ad hoc after the build instead, with omp's entitlements.
		skipBuiltinCodesign:
			process.platform === "darwin" &&
			(!crossBuild || crossBuild.platform === "darwin") &&
			env.BUN_NO_CODESIGN_MACHO_BINARY !== "1",
		buildVersion: releaseBuildVersion(env),
		storeFault: env.OMP_SESSION_STORE_FAULT || undefined,
	};
}

export async function buildBinary(plugins: readonly BunPlugin[] = []): Promise<void> {
	const options = localCompileOptions();
	// Generate inside the try so the finally always restores the empty checked-in
	// placeholders (stats client archive, docs index) even on failure.
	try {
		await runCommand(["bun", "--cwd=../stats", "run", "gen:stats"]);
		// Embed metadata for the same content-addressed viewer used by source exports.
		// Generate here too for clean checkouts that skipped install hooks.
		await runCommand(["bun", "--cwd=../collab-web", "run", "gen:export-viewer"]);
		await compileCodingAgent({ ...options, plugins });

		if (options.skipBuiltinCodesign) {
			await runCommand([
				"codesign",
				"--force",
				"--sign",
				"-",
				"--entitlements",
				path.join(repoRoot, "scripts", "macos-entitlements.plist"),
				options.outfile,
			]);
		}
	} finally {
		await runCommand(["bun", "--cwd=../stats", "run", "gen:stats:reset"]);
	}
}

if (import.meta.main) await buildBinary();
