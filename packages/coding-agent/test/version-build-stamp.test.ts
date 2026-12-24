import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { $ } from "bun";
import { version as packageVersion } from "../package.json" with { type: "json" };
import { localCompileOptions } from "../scripts/build-binary";
import { buildVersionDefine, compileCodingAgent, releaseBuildVersion } from "../scripts/compile-binary";

const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");
const repoRoot = path.resolve(import.meta.dir, "../../..");

async function versionLine(
	stamp: string | undefined,
	args: string[] = ["--no-addons", cliPath, "--version"],
): Promise<string> {
	const env = Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);
	delete env.PI_BUILD_VERSION;
	if (stamp !== undefined) env.PI_BUILD_VERSION = stamp;
	const proc = Bun.spawn([process.execPath, ...args], {
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

describe("omp --version", () => {
	it("prints the build's stamped version, so a release names itself", async () => {
		expect(await versionLine("18.18.6-sami.20261215-204018")).toBe("omp/18.18.6-sami.20261215-204018\n");
	}, 30_000);

	it("prints the package version when the build carries no stamp", async () => {
		expect(await versionLine(undefined)).toBe(`omp/${packageVersion}\n`);
		expect(await versionLine("  ")).toBe(`omp/${packageVersion}\n`);
	}, 30_000);

	// A `--version` after another launch flag reaches the launch command, which prints the version itself.
	it("prints the stamped version when --version follows another launch flag", async () => {
		expect(await versionLine("18.18.6-sami.20261215-204018", [cliPath, "--no-session", "--version"])).toBe(
			"18.18.6-sami.20261215-204018\n",
		);
	}, 30_000);
});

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

	it("stamps a local build (`bun run build`, and so the Nix package) from OMP_BUILD_VERSION", () => {
		expect(localCompileOptions({ OMP_BUILD_VERSION: "v18.18.6-sami.20261215-204018" }).buildVersion).toBe(
			"18.18.6-sami.20261215-204018",
		);
		expect(localCompileOptions({}).buildVersion).toBeUndefined();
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
