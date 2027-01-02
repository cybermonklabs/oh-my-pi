import { expect, test } from "bun:test";
import * as path from "node:path";

const packageDir = path.resolve(import.meta.dir, "..");
const pathsModule = path.join(packageDir, "src", "daemon", "paths.ts");

/**
 * In a fresh omp process that applies `daemon.enabled: false` with `OMP_DAEMON` set to
 * `userValue` (unset when undefined), the `OMP_DAEMON` its child work inherits and the one the
 * environment for its `/restart` replacement holds (null when absent).
 */
async function daemonEnvAfterConfigOff(userValue: string | undefined) {
	const script = [
		`import { restartEnvironment, setDaemonEnabled } from ${JSON.stringify(pathsModule)};`,
		"setDaemonEnabled(false);",
		"const restart = restartEnvironment(process.env).OMP_DAEMON ?? null;",
		"console.log(JSON.stringify({ child: process.env.OMP_DAEMON ?? null, restart }));",
	].join("\n");
	const env: Record<string, string | undefined> = { PATH: Bun.env.PATH, HOME: Bun.env.HOME, TMPDIR: Bun.env.TMPDIR };
	if (userValue !== undefined) env.OMP_DAEMON = userValue;
	const proc = Bun.spawn([process.execPath, "-e", script], { cwd: packageDir, env, stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout) as { child: string | null; restart: string | null };
}

test("/restart drops the OMP_DAEMON=off that daemon.enabled set, and child work still inherits it", async () => {
	expect(await daemonEnvAfterConfigOff(undefined)).toEqual({ child: "off", restart: null });
});

test("/restart keeps an OMP_DAEMON=off that the user set", async () => {
	expect(await daemonEnvAfterConfigOff("off")).toEqual({ child: "off", restart: "off" });
});
