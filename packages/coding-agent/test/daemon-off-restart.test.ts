import { expect, test } from "bun:test";
import * as path from "node:path";

const packageDir = path.resolve(import.meta.dir, "..");
const pathsModule = path.join(packageDir, "src", "daemon", "paths.ts");
const restartEnvModule = path.join(packageDir, "src", "daemon", "restart-env.ts");
const supervisor = path.join(import.meta.dir, "fixtures", "restart-supervisor.ts");
const supervisedChild = path.join(import.meta.dir, "fixtures", "daemon-off-supervised-child.ts");

/** A clean environment with `OMP_DAEMON` set to `userValue`, or unset when undefined. */
function baseEnv(userValue: string | undefined): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { PATH: Bun.env.PATH, HOME: Bun.env.HOME, TMPDIR: Bun.env.TMPDIR };
	if (userValue !== undefined) env.OMP_DAEMON = userValue;
	return env;
}

async function run(argv: string[], env: Record<string, string | undefined>): Promise<string> {
	const proc = Bun.spawn([process.execPath, ...argv], {
		cwd: packageDir,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

/**
 * In a fresh omp process that applies `daemon.enabled: false` with `OMP_DAEMON` set to
 * `userValue` (unset when undefined), the `OMP_DAEMON` its child work inherits and the one the
 * environment for its `/restart` replacement holds (null when absent).
 */
async function daemonEnvAfterConfigOff(userValue: string | undefined) {
	const script = [
		`import { setDaemonEnabled } from ${JSON.stringify(pathsModule)};`,
		`import { restartEnvironment } from ${JSON.stringify(restartEnvModule)};`,
		"setDaemonEnabled(false);",
		"const restart = restartEnvironment(process.env).OMP_DAEMON ?? null;",
		"console.log(JSON.stringify({ child: process.env.OMP_DAEMON ?? null, restart }));",
	].join("\n");
	return JSON.parse(await run(["-e", script], baseEnv(userValue))) as { child: string | null; restart: string | null };
}

/**
 * Through the real restart supervisor: its child applies `daemon.enabled: false` and asks for a
 * restart; the `OMP_DAEMON` the replacement starts with (null when absent).
 */
async function supervisedReplacementDaemonEnv(userValue: string | undefined): Promise<string | null> {
	const stdout = await run([supervisor, supervisedChild], baseEnv(userValue));
	const line = stdout.split("\n").find(text => text.includes('"replacement"'));
	if (!line) throw new Error(`the replacement did not report: ${stdout}`);
	const report: unknown = JSON.parse(line);
	if (!report || typeof report !== "object" || !("replacement" in report)) throw new Error(`bad report: ${line}`);
	return typeof report.replacement === "string" ? report.replacement : null;
}

test("/restart drops the OMP_DAEMON=off that daemon.enabled set, and child work still inherits it", async () => {
	expect(await daemonEnvAfterConfigOff(undefined)).toEqual({ child: "off", restart: null });
});

test("/restart keeps an OMP_DAEMON=off that the user set", async () => {
	expect(await daemonEnvAfterConfigOff("off")).toEqual({ child: "off", restart: "off" });
});

test("a supervised /restart drops the OMP_DAEMON=off that daemon.enabled set", async () => {
	expect(await supervisedReplacementDaemonEnv(undefined)).toBeNull();
}, 30_000);

test("a supervised /restart keeps an OMP_DAEMON=off that the user set", async () => {
	expect(await supervisedReplacementDaemonEnv("off")).toBe("off");
}, 30_000);
