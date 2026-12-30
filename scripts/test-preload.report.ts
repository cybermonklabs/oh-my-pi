/**
 * What test-preload.fixture.ts and test-preload.worker.ts report for each read and each child:
 * the test-runtime marker, unless a name the preload removes is still there.
 */

/**
 * The marker `env` holds (`"unset"` when none), or `leaked` and each name the preload removes
 * that `env` still holds. A child runs it as its source text, so it reads nothing from outside.
 */
export function seen(env: Record<string, string | undefined>): string {
	// test-preload.test.ts starts the run with these set: a name of the developer's machine, and
	// a blank server URL (scripts/test-env.ts).
	const leaked = ["OMP_PRELOAD_PROBE", "OMP_TEST_SQL_MYSQL_URL"]
		.filter(name => env[name] !== undefined)
		.map(name => `${name}=${JSON.stringify(env[name])}`);
	return leaked.length > 0 ? `leaked ${leaked.join(" ")}` : (env.PI_TEST_RUNTIME ?? "unset");
}

/** The arguments that make this Bun print what {@link seen} reports for its own environment. */
export const REPORT_ARGS = ["-e", `process.stdout.write((${seen})(process.env))`];
