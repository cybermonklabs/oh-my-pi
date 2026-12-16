import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { version as packageVersion } from "../package.json" with { type: "json" };

const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");

async function versionLine(stamp: string | undefined): Promise<string> {
	const env = Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);
	delete env.PI_BUILD_VERSION;
	if (stamp !== undefined) env.PI_BUILD_VERSION = stamp;
	const proc = Bun.spawn([process.execPath, "--no-addons", cliPath, "--version"], {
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
});
