/**
 * Where scripts/ci-test-ts.ts runs the coding-agent files too slow for a bucket chunk (`codingAgentOwnJobTests`): in
 * the `coding-agent-memory` mode alone, under their own watchdog bound, and in no bucket chunk. Read from the
 * runner's own `--dry-run` listing, which prints each command it would run and runs none.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const OWN_JOB_FILE = "test/task/base-memory.test.ts";

/** The `==> label` and `$ command` lines of a dry run of `mode`, in CI's sequential form. */
async function dryRun(mode: string): Promise<string> {
	const child = Bun.spawn([process.execPath, path.join(ROOT, "scripts/ci-test-ts.ts"), mode, "--dry-run"], {
		cwd: ROOT,
		env: { ...process.env, CI: "true", OMP_TEST_SHARD: "", OMP_TEST_CONCURRENCY: "" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

describe("ci-test-ts own-job files", () => {
	it("runs the base-memory file alone in coding-agent-memory, under its own watchdog bound", async () => {
		const out = await dryRun("coding-agent-memory");
		const commands = out.split("\n").filter(line => line.startsWith("$ "));
		expect(commands, out).toHaveLength(1);
		expect(commands[0], out).toContain(` ${OWN_JOB_FILE}`);
		expect(out).toContain(`own job: ${OWN_JOB_FILE}; watchdog 1500s`);
	});

	it("leaves the base-memory file out of every coding-agent bucket", async () => {
		const out = await dryRun("coding-agent-native");
		const commands = out.split("\n").filter(line => line.startsWith("$ "));
		expect(commands.length, `UNKNOWN: the native bucket listed no command\n${out}`).toBeGreaterThan(0);
		expect(
			commands.some(line => line.includes("test/task/")),
			`UNKNOWN: no test/task file listed\n${out}`,
		).toBe(true);
		for (const mode of ["coding-agent-singleton", "coding-agent-ui", "coding-agent-runtime", "coding-agent-native"]) {
			const listing = mode === "coding-agent-native" ? out : await dryRun(mode);
			expect(listing.includes(OWN_JOB_FILE), `${mode} lists ${OWN_JOB_FILE}`).toBe(false);
		}
	});
});
