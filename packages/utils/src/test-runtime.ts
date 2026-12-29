import type * as WorkerThreads from "node:worker_threads";

const BUN_TEST_ENTRY_PATTERN = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

/** True when the process is an explicitly marked test child or Bun is running a test entrypoint. */
export function isBunTestRuntime(): boolean {
	if (Bun.env.PI_TEST_RUNTIME === "1") return true;
	const hasTestEnvironment = Bun.env.BUN_ENV === "test" || Bun.env.NODE_ENV === "test";
	return hasTestEnvironment && BUN_TEST_ENTRY_PATTERN.test(Bun.main);
}

/**
 * The worker environment data (`setEnvironmentData` of `node:worker_threads`) that env.ts sets to
 * `true` in a test process. Every Worker the thread makes after that reads it, a Worker made with an
 * `env` of its own and a Worker of a Worker included; no child process does.
 */
export const TEST_REALM_DATA_KEY = "@oh-my-pi/test-realm";

/**
 * True in a thread that a thread of a test process made: a Worker keeps its test when its `env`
 * drops the marker (`env: {}`), as a child process does not.
 */
export function isTestRealmThread(): boolean {
	const { getEnvironmentData } = require("node:worker_threads") as typeof WorkerThreads;
	return getEnvironmentData(TEST_REALM_DATA_KEY) === true;
}

/** Makes every Worker this thread makes from now on a thread of a test ({@link isTestRealmThread}). */
export function markTestRealmThreads(): void {
	const { setEnvironmentData } = require("node:worker_threads") as typeof WorkerThreads;
	setEnvironmentData(TEST_REALM_DATA_KEY, true);
}
