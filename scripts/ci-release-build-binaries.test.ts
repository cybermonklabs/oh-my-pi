import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { $ } from "bun";
import { resolveCrossBuild } from "../packages/coding-agent/scripts/build-binary";
import {
	buildVersionDefine,
	compileCodingAgent,
	releaseBuildVersion,
} from "../packages/coding-agent/scripts/compile-binary";

const repoRoot = path.join(import.meta.dir, "..");

describe("Windows release binary target", () => {
	it("builds both Windows architecture release assets with their native runtimes", async () => {
		const result = await $`bun scripts/ci-release-build-binaries.ts --dry-run --targets win32-x64,win32-arm64`
			.cwd(repoRoot)
			.quiet()
			.nothrow();
		expect(result.exitCode).toBe(0);
		const output = result.text();
		expect(output).toContain("DRY RUN bun --cwd=packages/collab-web run gen:export-viewer --check");

		expect(output).toContain("Building packages/coding-agent/binaries/omp-windows-x64.exe...");
		expect(output).toContain(
			"DRY RUN Bun.build target=bun-windows-x64-baseline outfile=packages/coding-agent/binaries/omp-windows-x64.exe",
		);
		expect(output).toContain("Building packages/coding-agent/binaries/omp-windows-arm64.exe...");
		expect(output).toContain(
			"DRY RUN Bun.build target=bun-windows-arm64 outfile=packages/coding-agent/binaries/omp-windows-arm64.exe",
		);
		expect(output).toContain("external=fastembed,onnxruntime-node");
		expect(output).not.toContain("bun-windows-x64-modern");
	});

	it("resolves local Windows cross-build aliases for both architectures", () => {
		expect(resolveCrossBuild("win32-x64")).toEqual({
			id: "win32-x64",
			platform: "win32",
			arch: "x64",
			target: "bun-windows-x64-baseline",
		});
		expect(resolveCrossBuild("windows-x64")).toEqual({
			id: "windows-x64",
			platform: "win32",
			arch: "x64",
			target: "bun-windows-x64-baseline",
		});
		expect(resolveCrossBuild("win32-arm64")).toEqual({
			id: "win32-arm64",
			platform: "win32",
			arch: "arm64",
			target: "bun-windows-arm64",
		});
		expect(resolveCrossBuild("windows-arm64")).toEqual({
			id: "windows-arm64",
			platform: "win32",
			arch: "arm64",
			target: "bun-windows-arm64",
		});
	});
});

it("runs compiled bytecode containing dependency import.meta.resolve calls", async () => {
	using temp = TempDir.createSync("@omp-bytecode-");
	const entrypoint = temp.join("entry.ts");
	const outfile = temp.join(process.platform === "win32" ? "probe.exe" : "probe");
	await Bun.write(entrypoint, 'console.log(import.meta.resolve("node:fs"));\n');
	await compileCodingAgent({
		repoRoot: temp.path(),
		entrypoint,
		outfile,
		native: null,
	});
	const result = await $`${outfile}`.quiet().nothrow();
	expect(result.exitCode).toBe(0);
	expect(result.text().trim()).toBe("node:fs");
}, 30_000);

it("runs code behind a lazy import() from a split chunk of the compiled binary", async () => {
	using temp = TempDir.createSync("@omp-split-chunk-");
	const entrypoint = temp.join("entry.ts");
	const outfile = temp.join(process.platform === "win32" ? "probe.exe" : "probe");
	// The probe's dynamic import() is the chunk boundary under test: with
	// `splitting`, lazy.ts compiles into a separate embedded chunk.
	await Bun.write(temp.join("lazy.ts"), 'export const value = ["lazy", "chunk"].join(" ");\n');
	await Bun.write(entrypoint, 'const { value } = await import("./lazy.ts");\nconsole.log(value);\n');
	await compileCodingAgent({
		repoRoot: temp.path(),
		entrypoint,
		outfile,
		native: null,
	});
	const result = await $`${outfile}`.quiet().nothrow();
	expect(result.exitCode).toBe(0);
	expect(result.text().trim()).toBe("lazy chunk");
}, 30_000);

describe("build version stamp", () => {
	async function compileProbe(temp: TempDir, buildVersion: string | undefined): Promise<string> {
		const entrypoint = temp.join("entry.ts");
		const outfile = temp.join(process.platform === "win32" ? "probe.exe" : "probe");
		await Bun.write(entrypoint, 'console.log(JSON.stringify(process.env.PI_BUILD_VERSION ?? "unset"));\n');
		await compileCodingAgent({ repoRoot: temp.path(), entrypoint, outfile, native: null, buildVersion });
		return outfile;
	}

	it("compiles the stamp in, so the running environment cannot change it", async () => {
		using temp = TempDir.createSync("@omp-build-version-");
		const outfile = await compileProbe(temp, "18.18.6-sami.20261215-204018");
		const result = await $`${outfile}`
			.env({ ...process.env, PI_BUILD_VERSION: "spoofed" })
			.quiet()
			.nothrow();
		expect(result.exitCode).toBe(0);
		expect(result.text().trim()).toBe('"18.18.6-sami.20261215-204018"');
	}, 30_000);

	it("compiles an empty stamp into an unstamped build, so the environment cannot set one", async () => {
		using temp = TempDir.createSync("@omp-build-version-");
		const outfile = await compileProbe(temp, undefined);
		const result = await $`${outfile}`
			.env({ ...process.env, PI_BUILD_VERSION: "spoofed" })
			.quiet()
			.nothrow();
		expect(result.exitCode).toBe(0);
		expect(result.text().trim()).toBe('""');
	}, 30_000);

	it("passes the release tag from OMP_BUILD_VERSION without its leading v", async () => {
		const result = await $`bun scripts/ci-release-build-binaries.ts --dry-run --targets linux-x64`
			.cwd(repoRoot)
			.env({ ...process.env, OMP_BUILD_VERSION: "v18.18.6-sami.20261215-204018" })
			.quiet()
			.nothrow();
		expect(result.exitCode).toBe(0);
		expect(result.text()).toContain("build-version=18.18.6-sami.20261215-204018");
	});

	it("reads the release tag without its v, and nothing from a blank or missing value", () => {
		expect(releaseBuildVersion({ OMP_BUILD_VERSION: "v18.18.6-sami.20261215-204018" })).toBe(
			"18.18.6-sami.20261215-204018",
		);
		expect(releaseBuildVersion({ OMP_BUILD_VERSION: " 18.18.6-sami.1 " })).toBe("18.18.6-sami.1");
		expect(releaseBuildVersion({ OMP_BUILD_VERSION: "  " })).toBeUndefined();
		expect(releaseBuildVersion({})).toBeUndefined();
	});

	it("gives every bundle, the npm one included, a compiled-in value, empty without a stamp", () => {
		expect(buildVersionDefine(undefined)).toEqual({ "process.env.PI_BUILD_VERSION": '""' });
		expect(buildVersionDefine("18.18.6-sami.1")).toEqual({ "process.env.PI_BUILD_VERSION": '"18.18.6-sami.1"' });
	});
});
describe("macOS release binary entitlements", () => {
	it("allows Xcode MCP automation through Apple Events", async () => {
		const entitlements = await Bun.file(path.join(repoRoot, "scripts/macos-entitlements.plist")).text();

		expect(entitlements).toContain("<key>com.apple.security.automation.apple-events</key>\n\t<true/>");
	});
});
