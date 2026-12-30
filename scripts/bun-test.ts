#!/usr/bin/env bun
/**
 * `bun test` with the arguments given, in the environment of a test process (scripts/test-env.ts): the variables a test
 * process must not get from its caller are gone before Bun starts, so the workers of a `--parallel` run start without
 * them too. The packages' `test` scripts run through it.
 *
 * Start it with `bun --no-env-file`: then the environment it passes on is the one it got, and `bun test` loads the env
 * files of its directory itself, as it does when started directly.
 */
import { testEnv } from "./test-env";

const argv = [process.execPath, "test", ...process.argv.slice(2)];
const env = testEnv(process.env);

if (process.execve) {
	// The same process, so its terminal, its signals and its exit status are those of the `bun test` it becomes.
	try {
		process.execve(process.execPath, argv, env);
	} catch (error) {
		process.stderr.write(
			`bun-test: cannot start bun test: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exit(1);
	}
}

// Where there is no process.execve (Windows), `bun test` runs as a child.
const child = Bun.spawn(argv, { env, stdio: ["inherit", "inherit", "inherit"] });
process.exit(await child.exited);
