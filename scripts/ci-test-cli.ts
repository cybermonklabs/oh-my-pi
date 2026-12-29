import * as path from "node:path";
import { TempDir } from "../packages/utils/src/temp";
import { isScrubbedEnvVar } from "./ci-test-env";

/** Bun's settings that load a file or code into every Bun process: `--env-file`, `--preload`. */
const BUN_LOADER_NAMES = new Set(["BUN_OPTIONS", "BUN_INSPECT_PRELOAD"]);

/**
 * Whether the smoke starts omp without `name`: omp's own settings (`OMP_*`, `PI_*`), the
 * credentials the test runner scrubs, and Bun's settings that would load a developer's file into a
 * Bun-run omp (`BUN_OPTIONS`, `BUN_INSPECT_PRELOAD`), in any case (Windows reads
 * `oMp_Auth_Broker_Url` as `OMP_AUTH_BROKER_URL`).
 */
export function isSmokeDroppedName(name: string): boolean {
	const key = name.toUpperCase();
	return key.startsWith("OMP_") || key.startsWith("PI_") || BUN_LOADER_NAMES.has(key) || isScrubbedEnvVar(key);
}

export function smokeEnv(base: Record<string, string | undefined>, runtime: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(base)) {
		if (value !== undefined && !isSmokeDroppedName(name)) env[name] = value;
	}
	const xdg = path.join(runtime, "xdg");
	return {
		...env,
		HOME: runtime,
		USERPROFILE: runtime,
		PI_CODING_AGENT_DIR: path.join(runtime, "agent"),
		XDG_CACHE_HOME: xdg,
		XDG_CONFIG_HOME: xdg,
		XDG_DATA_HOME: xdg,
		XDG_STATE_HOME: xdg,
	};
}

if (import.meta.main && process.argv[2] === "--dropped-names") {
	// For scripts/install-tests/run-ci.sh: the names of this environment the installed CLI starts
	// without, one per line, as the source smoke below starts it.
	process.stdout.write(
		Object.keys(process.env)
			.filter(isSmokeDroppedName)
			.map(name => `${name}\n`)
			.join(""),
	);
} else if (import.meta.main) {
	const cli = path.resolve(import.meta.dir, "../packages/coding-agent/src/cli.ts");
	await using runtime = await TempDir.create("@omp-source-smoke-");
	const env = smokeEnv(process.env, runtime.path());
	for (const args of [["--version"], ["--help"], ["stats", "--help"], ["--smoke-test"]]) {
		const child = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
			cwd: runtime.path(),
			env,
			stdio: ["ignore", "inherit", "inherit"],
		});
		const code = await child.exited;
		if (code !== 0) {
			process.exitCode = code;
			break;
		}
	}
}
