/**
 * The `OMP_DAEMON=off` this process exports for `daemon.enabled: false`, and the environment of the
 * omp that replaces it on `/restart`. Light enough for the restart supervisor, which loads before
 * the profile is set.
 */
import { DAEMON_ENABLED_ENV } from "./protocol";

/** Whether this process set `OMP_DAEMON=off` from `daemon.enabled: false`, not the user. */
let exportedOff = false;

/** Export `OMP_DAEMON=off` for `daemon.enabled: false`, so workers and child processes refuse the daemon too. */
export function exportDaemonOff(): void {
	process.env[DAEMON_ENABLED_ENV] = "off";
	exportedOff = true;
}

/**
 * `OMP_DAEMON` of `env` as the user set it: undefined when it is unset or holds the `off` this
 * process exported from its config.
 */
export function userDaemonFlag(env: Record<string, string | undefined> = process.env): string | undefined {
	const raw = env[DAEMON_ENABLED_ENV];
	return exportedOff && raw === "off" ? undefined : raw;
}

/**
 * The environment for the omp that replaces this one (`/restart`, direct or through the restart
 * supervisor): `env` without the `OMP_DAEMON=off` this process set from its config, so the new omp
 * reads `daemon.enabled` again. An `OMP_DAEMON` the user set stays.
 */
export function restartEnvironment(env: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key in env) {
		const value = env[key];
		if (value !== undefined) result[key] = value;
	}
	if (userDaemonFlag(result) === undefined) delete result[DAEMON_ENABLED_ENV];
	return result;
}
