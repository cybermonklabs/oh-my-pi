import * as path from "node:path";
import { TempDir } from "../packages/utils/src/temp";
import { isProductionChildDroppedName } from "./test-env";

/**
 * The environment of the source omp the smoke starts as production: the shell's, without the names
 * a child a test starts as production starts without (`isProductionChildDroppedName`: a developer's
 * auth broker, profile and omp's directories among them, and the test marker), in a home and
 * directories of `runtime`'s own.
 */
export function smokeEnv(
	base: Record<string, string | undefined>,
	runtime: TempDir,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(base)) {
		if (value !== undefined && !isProductionChildDroppedName(name, platform)) env[name] = value;
	}
	return {
		...env,
		HOME: runtime.path(),
		USERPROFILE: runtime.path(),
		PI_CODING_AGENT_DIR: runtime.join("agent"),
		XDG_CACHE_HOME: runtime.join("xdg"),
		XDG_CONFIG_HOME: runtime.join("xdg"),
		XDG_DATA_HOME: runtime.join("xdg"),
		XDG_STATE_HOME: runtime.join("xdg"),
	};
}

if (import.meta.main) {
	if (process.argv[2] === "--dropped-names") {
		// For scripts/install-tests/run-ci.sh: the names of this environment the installed CLI starts
		// without, one per line, as the source smoke below starts it.
		const names = Object.keys(process.env).filter(name => isProductionChildDroppedName(name));
		process.stdout.write(names.map(name => `${name}\n`).join(""));
	} else {
		const cli = path.resolve(import.meta.dir, "../packages/coding-agent/src/cli.ts");
		await using runtime = await TempDir.create("@omp-source-smoke-");
		const env = smokeEnv(process.env, runtime);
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
}
