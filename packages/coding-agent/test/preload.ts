/**
 * Preloaded by `bun test` (bunfig.toml at the repository root and in every package with tests). A test process gets
 * none of the `OMP_*` and `PI_*` variables that scripts/test-env.ts clears; a test that exercises one sets it itself.
 * The repository's runners (scripts/ci-test-ts.ts, and scripts/bun-test.ts behind the packages' `test` scripts) start
 * `bun test` without them. This preload holds a `bun test` started some other way to the same.
 *
 * Deleting a variable from `process.env` hides it from JavaScript only. Native code, such as the bash tool's shell,
 * reads the environment the process started with, and Bun gives that environment to a child it spawns without an
 * `env`. So on Linux a run that got a cleared variable replaces itself with the same command in a clean environment
 * (`process.execve`). It stays the same process, so its terminal, its signals and its exit status are those of the run
 * that was started. A `--parallel` worker cannot start again: before it loads the preload it has taken its first test
 * file from the coordinator over descriptor 3, which a new start closes. Such a worker, and a run that cannot start
 * again, runs no test and exits 1. Elsewhere the variables are cleared from JavaScript's view only.
 *
 * The promise is about the caller's environment. A Bun child that a test starts also loads the `.env` files of its
 * directory itself, which no setting of this process can stop.
 *
 * Then it points `OMP_DAEMON_DIR` at a temp dir of the process's own, and stops what starts there once the process's
 * tests have run (test/preload-daemon.ts), so no test reaches or leaves the shared per-user daemon. The value reaches
 * the bash tool's shell, a `node:child_process` child and a child given an `env` built from `process.env`. A child
 * that Bun starts without an `env` gets the environment the process started with instead, which lacks it. A `bun test`
 * that a test starts with this environment gets a dir of its own: its preload drops the inherited one, which a mark
 * beside it shows is a parent test run's, before it checks for a caller's variables.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isClearedTestVariable } from "../../../scripts/test-env";
import { isTestWorker, restartArgs } from "./preload-args";
import { forgetInheritedDaemonDir, isolateDaemonDir } from "./preload-daemon";

/** Set on the run this preload starts again: its pid, which `process.execve` keeps. */
const RESTARTED = "OMP_TEST_PRELOAD_RESTARTED";

/** The launcher that starts `bun test` without the cleared variables. */
const LAUNCHER = `bun --no-env-file ${path.resolve(import.meta.dir, "../../../scripts/bun-test.ts")}`;

/** The command line this run started with; `process.argv` holds only the resolved test files. */
function startCommandLine(): string[] | undefined {
	try {
		return fs.readFileSync("/proc/self/cmdline", "utf8").split("\0").slice(0, -1);
	} catch {
		return undefined;
	}
}

/** Start this run again without the `cleared` variables. Returns only on failure, with the reason. */
function restart(commandLine: string[], cleared: string[]): string {
	if (!process.execve) return "this Bun has no process.execve";
	// `process.execve` closes every descriptor above stderr, also any the caller passed: Bun marks them all close-on-exec
	// as it starts. Bun also holds files of its own open here (every loaded module under `--watch`), so a descriptor the
	// caller passed cannot be told from one of Bun's.
	const env: Record<string, string | undefined> = { ...process.env, [RESTARTED]: String(process.pid) };
	for (const name of cleared) delete env[name];
	try {
		process.execve(process.execPath, [commandLine[0], ...restartArgs(commandLine.slice(1))], env);
	} catch (error) {
		return `process.execve failed: ${error instanceof Error ? error.message : String(error)}`;
	}
	return "process.execve returned";
}

function refuse(message: string): never {
	process.stderr.write(`test preload: ${message} No test ran.\n`);
	process.exit(1);
}

const isRestart = process.env[RESTARTED] === String(process.pid);
delete process.env[RESTARTED];
delete Bun.env[RESTARTED];
forgetInheritedDaemonDir();
const cleared = Object.keys(process.env).filter(isClearedTestVariable);

if (cleared.length > 0 && !isRestart && process.platform === "linux") {
	const names = cleared.join(", ");
	const commandLine = startCommandLine();
	if (commandLine && isTestWorker(commandLine.slice(1))) {
		refuse(
			`this --parallel worker got ${names} from the run that started it, and a worker cannot start again ` +
				"without them: it has taken its first test file from that run over descriptor 3, which a new start " +
				`closes. Start the run with \`${LAUNCHER} <arguments>\`, which starts bun test without these ` +
				"variables, or run bun test without --parallel. If a .env or .env.test file in the run's directory " +
				"sets them, remove them there: a --parallel run passes that file's values to its workers.",
		);
	}
	const reason = commandLine ? restart(commandLine, cleared) : "its command line (/proc/self/cmdline) cannot be read";
	refuse(
		`this run got ${names} from its caller and must start again without them, but ${reason}. Run the tests ` +
			`from an environment without these variables, for example with \`${LAUNCHER} <arguments>\`.`,
	);
}

for (const env of [process.env, Bun.env]) {
	for (const name of Object.keys(env)) {
		if (isClearedTestVariable(name)) delete env[name];
	}
}

isolateDaemonDir();
