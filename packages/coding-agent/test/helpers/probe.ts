import { expect } from "bun:test";
import * as path from "node:path";

/**
 * The timeout a test that runs a probe passes to bun. The probe's process loads the coding agent's module graph before
 * it does anything, which takes seconds on a loaded machine, and bun's 5 s default would then end the test before its
 * expect, whatever the code under test did.
 */
export const PROBE_TEST_TIMEOUT_MS = 60_000;

/**
 * Runs the probe `test/fixtures/<fixture>` with `args` in a bun process of its own, from the repository root, and
 * answers the JSON it printed. A probe reports what a test cannot observe in the runner's process: Bun's test runner
 * fails a test on any unhandled rejection.
 */
export async function runProbe(fixture: string, ...args: string[]): Promise<unknown> {
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../fixtures", fixture), ...args], {
		cwd: path.join(import.meta.dir, "../../../.."),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout);
}
