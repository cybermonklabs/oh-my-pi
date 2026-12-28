/**
 * Child process for test/task/isolation-worktree-registration.test.ts: runs rcopy isolation starts (and a detach) of
 * one repository at once, with the `git` the test put first on this process's PATH, and prints what each did as one
 * JSON line. The natives read this process's own environment, which is why this runs in a child.
 *
 * usage: worktree-registration-probe.ts <scenario: adds|detach> <repo> <base dir> <state dir>
 */
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

const [scenario, repo, base, state] = process.argv.slice(2);
if (!scenario || !repo || !base || !state) throw new Error("usage: <adds|detach> <repo> <base dir> <state dir>");

const merged = (name: string): string => path.join(base, name, "m");
const settle = async (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "ok",
		error => `failed: ${error instanceof Error ? error.message : String(error)}`,
	);

for (const name of ["a", "b"]) await fs.mkdir(path.join(base, name), { recursive: true });

if (scenario === "adds") {
	// Both starts at once, as the task tool starts isolated subagents of one batch.
	const results = await Promise.all(
		["a", "b"].map(name => settle(natives.isoStart(natives.IsoBackendKind.Rcopy, repo, merged(name)))),
	);
	process.stdout.write(`${JSON.stringify({ results })}\n`);
} else if (scenario === "detach") {
	// `a` registered alone, then its registration is deleted (as ensureIsolation detaches it) while `b`'s add runs.
	const first = await settle(natives.isoStart(natives.IsoBackendKind.Rcopy, repo, merged("a")));
	await fs.rm(path.join(state, "add-done"), { force: true });
	const commonDir = vcs.requireGit(repo).info().commonDir;
	const second = settle(natives.isoStart(natives.IsoBackendKind.Rcopy, repo, merged("b")));
	while (!existsSync(path.join(state, "inflight"))) await Bun.sleep(10);
	const detach = await settle(vcs.detachGitDir(merged("a"), commonDir));
	// Whether `b`'s add had finished when the detach returned.
	const addDoneAtDetach = existsSync(path.join(state, "add-done"));
	process.stdout.write(`${JSON.stringify({ first, detach, addDoneAtDetach, second: await second })}\n`);
} else {
	throw new Error(`unknown scenario: ${scenario}`);
}
