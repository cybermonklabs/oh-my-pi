/**
 * Helpers for the `omp mv` rows of SQL-stored sessions: run the CLI as a child process with a given environment.
 */
import * as path from "node:path";

const CLI = path.join(import.meta.dir, "../../src/cli.ts");

/** The environment of a child `omp`: an `undefined` value leaves the name out of this process's environment. */
export type Env = Record<string, string | undefined>;

/** The environment `env` asks for on top of this process's: an `undefined` value leaves the name out. */
export function childEnv(env: Env): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries({ ...process.env, NO_COLOR: "1", PI_NO_TITLE: "1", ...env })) {
		if (value !== undefined) result[key] = value;
	}
	return result;
}

/** Run `omp <args>` in `cwd` and collect its exit code and output. */
export async function omp(args: string[], env: Env, cwd: string) {
	const child = Bun.spawn([process.execPath, CLI, ...args], {
		cwd,
		env: childEnv(env),
		stdout: "pipe",
		stderr: "pipe",
		timeout: 45_000,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr, pid: child.pid };
}

/** `text` with each run of white space as one space, so a wrapped help line reads as one sentence. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ");
}
