/**
 * The environment of a test process: the caller's environment without its `OMP_*` and `PI_*` variables, such as a
 * parent omp session's session file and session storage settings, except the `OMP_TEST_*`, `PI_TEST_*` and
 * `OMP_E2E_*` names and the names in `KEPT_NAMES`. A test that exercises a removed variable sets it itself.
 *
 * scripts/ci-test-ts.ts and scripts/bun-test.ts start `bun test` without the removed variables, and the test preload
 * (packages/coding-agent/test/preload.ts) uses the same list.
 */

const KEPT_PREFIXES = ["OMP_TEST_", "PI_TEST_", "OMP_E2E_"];
const KEPT_NAMES = new Set([
	"OMP_FORCE_RUST_TASKS",
	"OMP_REQUIRE_TERN",
	"PI_LOCAL_LLM",
	"PI_NO_LOCAL_LLM",
	"PI_NO_PTY",
	"PI_PYTHON_INTEGRATION",
	"PI_SHELL_PERSIST",
	"PI_UI_SCREEN_RUNNER",
	"PI_NATIVES_DIR",
]);

/** Whether a test process must not get `name` from its caller. */
export function isClearedTestVariable(name: string): boolean {
	if (!name.startsWith("OMP_") && !name.startsWith("PI_")) return false;
	return !KEPT_NAMES.has(name) && !KEPT_PREFIXES.some(prefix => name.startsWith(prefix));
}

/** `env` without the variables a test process must not get from its caller. */
export function testEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	const clean = { ...env };
	for (const name of Object.keys(clean)) {
		if (isClearedTestVariable(name)) delete clean[name];
	}
	return clean;
}
