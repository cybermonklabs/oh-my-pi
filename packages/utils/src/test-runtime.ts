import type * as WorkerThreads from "node:worker_threads";

const BUN_TEST_ENTRY_PATTERN = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * True when the process is an explicitly marked test child or Bun is running a test entrypoint.
 *
 * A process a test spawns, such as an omp CLI, has a production entrypoint, so only the
 * `PI_TEST_RUNTIME=1` marker it inherits makes it a test child. In this repository a
 * `bun test` started at the root or in a workspace with tests preloads
 * `scripts/test-preload.ts`, which puts that marker in the environment every child inherits.
 */
export function isBunTestRuntime(): boolean {
	if (Bun.env.PI_TEST_RUNTIME === "1") return true;
	const hasTestEnvironment = Bun.env.BUN_ENV === "test" || Bun.env.NODE_ENV === "test";
	return hasTestEnvironment && BUN_TEST_ENTRY_PATTERN.test(Bun.main);
}

/**
 * Whether Bun's test runner runs this process, as Bun itself reports it: its test hooks accept a
 * registration only inside the runner, and `afterAll()` throws ("Cannot use afterAll() outside of
 * the test runner") anywhere else, such as a child a test spawns with `PI_TEST_RUNTIME=1`.
 * `isBunTestRuntime()` cannot tell: `bun test` runs a file named on its command line whatever the
 * name, and keeps a `NODE_ENV` the caller set. `Bun.jest` is the hook API `bun:test` exports,
 * reached through the global so a bundler need not resolve `bun:test`. The hook does nothing.
 * Read when this module loads, in the runner's collection phase, so a test body that outlives
 * its test still sees the answer.
 */
const BUN_TEST_RUNNER = ((): boolean => {
	try {
		const jest: unknown = Reflect.get(Bun, "jest");
		if (typeof jest !== "function") return false;
		const hooks: unknown = jest(Bun.main);
		if (!hooks || typeof hooks !== "object" || !("afterAll" in hooks) || typeof hooks.afterAll !== "function") {
			return false;
		}
		hooks.afterAll(() => {});
		return true;
	} catch {
		return false;
	}
})();

/** True in a process Bun's test runner runs test files in (see {@link BUN_TEST_RUNNER}). */
export function isBunTestRunner(): boolean {
	return BUN_TEST_RUNNER;
}

/**
 * The worker environment data (`setEnvironmentData` of `node:worker_threads`) that the
 * repository's test preload (`scripts/test-preload.ts`) sets to `true` in the process Bun's test
 * runner runs. Every thread of that process reads it, a Worker made with an `env` of its own and a
 * Worker of a Worker included; no child process does.
 */
export const BUN_TEST_RUNNER_DATA_KEY = "@oh-my-pi/bun-test-runner";

/**
 * True in the process Bun's test runner runs and in every thread of it. A thread's directory is the
 * process's, where `bun test` started, so this tells omp not to read the `.env` of that directory as
 * a project's. A child a test spawns is no thread of it, and answers false.
 */
export function isBunTestRunnerThread(): boolean {
	if (BUN_TEST_RUNNER) return true;
	// Required, not imported: the test preload replaces the module's `Worker`, which an import made
	// before that would keep (see the preload).
	const { getEnvironmentData } = require("node:worker_threads") as typeof WorkerThreads;
	return getEnvironmentData(BUN_TEST_RUNNER_DATA_KEY) === true;
}

/**
 * The worker environment data that env.ts sets to `true` in a test realm (see
 * {@link isTestRealmThread}). Every Worker the thread makes after that reads it, a Worker made with
 * an `env` of its own and a Worker of a Worker included; no child process does.
 */
export const TEST_REALM_DATA_KEY = "@oh-my-pi/test-realm";

/**
 * True in a thread that a thread of a test realm made: a Worker of a process marked as a test's
 * keeps that realm when its `env` drops the marker (`env: {}`), as a child process does not.
 */
export function isTestRealmThread(): boolean {
	const { getEnvironmentData } = require("node:worker_threads") as typeof WorkerThreads;
	return getEnvironmentData(TEST_REALM_DATA_KEY) === true;
}

/** Makes every Worker this thread makes from now on a thread of a test realm ({@link isTestRealmThread}). */
export function markTestRealmThreads(): void {
	const { setEnvironmentData } = require("node:worker_threads") as typeof WorkerThreads;
	setEnvironmentData(TEST_REALM_DATA_KEY, true);
}
