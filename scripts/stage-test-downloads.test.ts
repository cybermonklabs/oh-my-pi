import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// scripts/stage-test-downloads.ts, run from this test process: its proxy is the test environment's dead
// loopback port, so any download it tries is refused, and an empty HOME has nothing staged.

const repoRoot = path.join(import.meta.dir, "..");
const cleanups: string[] = [];
afterEach(async () => {
	for (const dir of cleanups.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function stage(args: string[], env: Record<string, string>): Promise<{ code: number; output: string }> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stage-test-downloads-"));
	cleanups.push(home);
	const proc = Bun.spawn([process.execPath, "scripts/stage-test-downloads.ts", ...args], {
		cwd: repoRoot,
		env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, output: `${out}${err}` };
}

describe("stage-test-downloads.ts", () => {
	test("fails by name on a PUPPETEER_EXECUTABLE_PATH that names no file", async () => {
		const missing = path.join(os.tmpdir(), "omp-no-such-chrome", "chrome");
		const { code, output } = await stage([], { PUPPETEER_EXECUTABLE_PATH: missing });
		expect(code).toBe(1);
		expect(output).toContain(`Chromium (PUPPETEER_EXECUTABLE_PATH names ${missing}, which does not exist)`);
	}, 60_000);

	test("fails by name on a PUPPETEER_EXECUTABLE_PATH that names a directory or a file it cannot run", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pin-"));
		cleanups.push(dir);
		const plain = path.join(dir, "chrome");
		await Bun.write(plain, "#!/bin/sh\n");
		await fs.chmod(plain, 0o644);
		const asDir = await stage([], { PUPPETEER_EXECUTABLE_PATH: dir });
		expect(asDir.output).toContain(`Chromium (PUPPETEER_EXECUTABLE_PATH names ${dir}, which is not a file)`);
		const notExecutable = await stage([], { PUPPETEER_EXECUTABLE_PATH: plain });
		expect(notExecutable.output).toContain(
			`Chromium (PUPPETEER_EXECUTABLE_PATH names ${plain}, which is not executable)`,
		);
	}, 60_000);

	test("leaves Chromium alone when told no browser test runs", async () => {
		const missing = path.join(os.tmpdir(), "omp-no-such-chrome", "chrome");
		const { output } = await stage(["--no-chromium"], { PUPPETEER_EXECUTABLE_PATH: missing });
		expect(output).toContain("could not fetch grammar tlaplus");
		expect(output).not.toContain("Chromium");
	}, 60_000);
});
