/**
 * The environment of a test process. A test process inherits its caller's environment, and a parent omp session
 * exports its own state there: its session file and id, its session store, its profile and agent dir, an auth broker
 * token, config overlays (`PI_CONFIG_FILES`, which outrank the settings a test writes). Through any of them a test
 * would read or write the caller's state, so a test process gets no `OMP_*` or `PI_*` variable from its caller. A test
 * that exercises one sets it itself.
 *
 * Kept are the switches a caller sets to choose what the suite runs: the `OMP_TEST_*`, `PI_TEST_*` and `OMP_E2E_*`
 * namespaces (opt-ins for live services, the CI runner's `PI_TEST_RUNTIME` marker, a test's handshake with the
 * `bun test` child it starts), the switches named below, and `PI_NATIVES_DIR`, the caller's choice of native addon
 * cache.
 *
 * scripts/ci-test-ts.ts and scripts/bun-test.ts start `bun test` in this environment, so a `--parallel` run and its
 * workers start clean. The test preload (packages/coding-agent/test/preload.ts) holds a `bun test` started some other
 * way to it.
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
