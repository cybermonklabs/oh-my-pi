/**
 * A developer's `.env` files must not decide what a test sees: the bunfigs that run the suites turn Bun's
 * `.env` autoload off, and the preload (test/preload.ts) makes every process a test starts a test process.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const PROBE = "OMP_TEST_DOTENV_ISOLATION_PROBE";

let dirs: TempDir[] = [];
afterEach(async () => {
	await Promise.all(dirs.map(dir => dir.remove()));
	dirs = [];
});

/** A temp dir holding a `.env` that sets the probe name, and `bunfig` copied in as its bunfig.toml. */
function dirWithDotenv(bunfig?: string): string {
	const dir = TempDir.createSync("omp-test-dotenv-");
	dirs.push(dir);
	fs.writeFileSync(dir.join(".env"), `${PROBE}=from-dotenv\n`);
	if (bunfig) fs.copyFileSync(bunfig, dir.join("bunfig.toml"));
	return dir.path();
}

/** What a Bun child started in `cwd` with `env` finds in its environment. */
async function childSees(cwd: string, env: Record<string, string | undefined>) {
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`process.stdout.write(JSON.stringify([process.env.${PROBE} ?? null, process.env.PI_TEST_RUNTIME ?? null]))`,
		],
		{ cwd, env, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const [probe, testRuntime] = JSON.parse(stdout) as [string | null, string | null];
	return { probe, testRuntime };
}

describe("a developer's .env files in tests", () => {
	const unmarked = { ...process.env, BUN_OPTIONS: undefined, PI_TEST_RUNTIME: undefined, [PROBE]: undefined };

	it("reach a Bun child that nothing stops", async () => {
		expect((await childSees(dirWithDotenv(), unmarked)).probe).toBe("from-dotenv");
	});

	it.each([
		["the root bunfig.toml", path.join(repoRoot, "bunfig.toml")],
		["the coding-agent bunfig.toml", path.join(repoRoot, "packages", "coding-agent", "bunfig.toml")],
	])("stay out of a Bun command run beside %s", async (_name, bunfig) => {
		expect((await childSees(dirWithDotenv(bunfig), unmarked)).probe).toBeNull();
	});

	it("stay out of a process a test starts, which is a test process", async () => {
		expect(await childSees(dirWithDotenv(), { ...process.env, [PROBE]: undefined })).toEqual({
			probe: null,
			testRuntime: "1",
		});
	});
});
