/**
 * Child process for test/task/isolation-worktree-registration.test.ts: runs rcopy isolation starts (and a detach) of
 * one repository, with the `git` the test put first on this process's PATH, and prints what each did as one JSON
 * line. The natives read this process's own environment, which is why this runs in a child.
 *
 * usage: worktree-registration-probe.ts <scenario> <repo> <base dir> <state dir> [name]
 *   adds          two starts at once
 *   detach        one start, then its registration deleted while a second start registers
 *   one <name>    one start, once the test writes `go`
 *   start <name>  one start with an AbortSignal and an onNotice callback: prints its result, each notice and when it
 *                 came, and when the start settled (milliseconds after the start began). With PROBE_WAIT_GO set it
 *                 first writes `ready-<name>` (this process's pid) and waits for `go-<name>`; with PROBE_ABORT_MS it
 *                 aborts the start's signal that long after the start began.
 *   pair          two starts at once that share one onNotice callback: prints both results and every notice
 *   ensure <name> one ensureIsolation of the repository with the rcopy backend, as the task tool starts a subagent
 */
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ensureIsolation } from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

const [scenario, repo, base, state, name] = process.argv.slice(2);
if (!scenario || !repo || !base || !state) throw new Error("usage: <scenario> <repo> <base dir> <state dir> [name]");

const merged = (name: string): string => path.join(base, name, "m");
const settle = async (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "ok",
		error => `failed: ${error instanceof Error ? error.message : String(error)}`,
	);

for (const dir of new Set(["a", "b", name ?? "a"])) await fs.mkdir(path.join(base, dir), { recursive: true });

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
} else if (scenario === "one" && name) {
	// One start of `name` in this process, as another omp process of the same repository starts its own: it waits
	// for the test's `go`, so the starts of every process begin together.
	await fs.writeFile(path.join(state, `ready-${name}`), "");
	while (!existsSync(path.join(state, "go"))) await Bun.sleep(5);
	const result = await settle(natives.isoStart(natives.IsoBackendKind.Rcopy, repo, merged(name)));
	process.stdout.write(`${JSON.stringify({ result })}\n`);
} else if (scenario === "start" && name) {
	if (process.env.PROBE_WAIT_GO) {
		await fs.writeFile(path.join(state, `ready-${name}`), String(process.pid));
		while (!existsSync(path.join(state, `go-${name}`))) await Bun.sleep(5);
	}
	const controller = new AbortController();
	const notices: { ms: number; notice: string }[] = [];
	const began = performance.now();
	let abortMs: number | null = null;
	// The native lock wait runs on the platform clock, so the abort does too: no fake timer reaches native code.
	const abortAfter = Number(process.env.PROBE_ABORT_MS ?? 0);
	const abort =
		abortAfter > 0
			? setTimeout(() => {
					abortMs = Math.round(performance.now() - began);
					controller.abort();
				}, abortAfter)
			: undefined;
	const result = await settle(
		natives.isoStart(natives.IsoBackendKind.Rcopy, repo, merged(name), controller.signal, (_error, notice) => {
			notices.push({ ms: Math.round(performance.now() - began), notice });
		}),
	);
	const settledMs = Math.round(performance.now() - began);
	clearTimeout(abort);
	process.stdout.write(`${JSON.stringify({ pid: process.pid, result, notices, abortMs, settledMs })}\n`);
} else if (scenario === "pair") {
	const notices: string[] = [];
	const onNotice = (_error: Error | null, notice: string): void => {
		notices.push(notice);
	};
	const results = await Promise.all(
		["a", "b"].map(name =>
			settle(natives.isoStart(natives.IsoBackendKind.Rcopy, repo, merged(name), undefined, onNotice)),
		),
	);
	process.stdout.write(`${JSON.stringify({ results, notices })}\n`);
} else if (scenario === "ensure" && name) {
	const result = await settle(ensureIsolation(repo, name, natives.IsoBackendKind.Rcopy));
	process.stdout.write(`${JSON.stringify({ result })}\n`);
} else {
	throw new Error(`unknown scenario: ${scenario}`);
}
