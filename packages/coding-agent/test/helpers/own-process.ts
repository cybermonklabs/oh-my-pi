/**
 * Runs one row of a test file again, in a `bun test` process of its own: for a check that reads the whole heap of
 * its process (a heap snapshot, or whether a collection let an object go), which in a run of many files would also
 * read whatever the earlier files left.
 */
import { expect } from "bun:test";
import * as path from "node:path";

/** Set only in a process {@link runInOwnProcess} starts: the name of the one row it runs there. */
export const OWN_PROCESS_PROBE = process.env.OMP_TEST_OWN_PROCESS_PROBE;

/**
 * Runs the row named `probe` of the test file `file` (its `import.meta.path`) in a `bun test` process of its own,
 * started from `env` with concurrent JIT compilation off, checks that exactly that row ran there and passed, and
 * returns that process's output. The probe row registers to run only where {@link OWN_PROCESS_PROBE} is `probe`; the
 * row that calls this skips wherever {@link OWN_PROCESS_PROBE} is set, and has the probe row's timeout.
 *
 * A heap snapshot covers every object of its process, and the files of one `bun test --isolate` process share one
 * heap: past Bun 1.4.5's limits a V8-format snapshot comes back empty (oven-sh/bun#46877) and a JavaScriptCore-format
 * one aborts the process (oven-sh/WebKit#920). And in a process whose earlier files warmed the code under test, an
 * optimizing-JIT compile plan on a background thread can keep an object reachable past any deadline a check sets.
 */
export async function runInOwnProcess(
	file: string,
	probe: string,
	env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
	const childEnv: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) if (value !== undefined) childEnv[key] = value;
	childEnv.BUN_JSC_useConcurrentJIT = "0";
	childEnv.OMP_TEST_OWN_PROCESS_PROBE = probe;
	// The limit scripts/ci-test-ts.ts gives `bun test`: without it a hook that sets none of its own gets Bun's 5 s.
	const timeoutMs = (Number(env.OMP_TEST_TIMEOUT) || 30) * 1000;
	const child = Bun.spawn(
		[process.execPath, "test", file, "--test-name-pattern", RegExp.escape(probe), `--timeout=${timeoutMs}`],
		{
			// The package's own bunfig.toml decides what a `bun test` started here preloads.
			cwd: path.join(import.meta.dir, "../.."),
			env: childEnv,
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const output = `${stdout}\n${stderr}`;
	expect(exitCode, output).toBe(0);
	// Exactly the probe row ran, and passed: a probe row that skipped itself would exit 0 too.
	expect(output).toMatch(/^\s*1 pass$/m);
	expect(output).toMatch(/^\s*0 fail$/m);
	return output;
}
