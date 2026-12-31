/**
 * Isolated subagents of one repository that start together each register a linked worktree in it (the rcopy backend's
 * `git worktree add`) and soon delete that registration again (`detachGitDir`). Git takes no lock there: an add reads
 * every registration and dies on one that another add is still writing, or that a detach is deleting
 * (`fatal: failed to read .git/worktrees/m/commondir: Success`), and the subagent whose add died never started.
 *
 * The `git` first on the probe process's PATH stands in for that race: a `worktree add` that starts while another is
 * still running (in any process) fails as git does. A running add first waits for a barrier: every step the scenario
 * names in `$PROBE_STATE/barrier` has been asked for (the probe writes each name just before it starts the step). It
 * then holds until another add has failed, until `released` appears, or for two seconds. So a step that does not wait
 * for the running add runs inside it, and the rows cannot pass by running the steps one after another.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const PROBE = path.join(import.meta.dir, "../fixtures/worktree-registration-probe.ts");

const FAKE_GIT = `#!/bin/sh
if [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "add" ]; then
	if ! mkdir "$PROBE_STATE/inflight" 2>/dev/null; then
		: > "$PROBE_STATE/overlap"
		echo "fatal: failed to read .git/worktrees/m/commondir: Success" >&2
		exit 128
	fi
	if [ -f "$PROBE_STATE/barrier" ]; then
		for name in $(cat "$PROBE_STATE/barrier"); do
			ticks=0
			while [ ! -e "$PROBE_STATE/$name" ]; do
				if [ "$ticks" -ge 600 ]; then
					: > "$PROBE_STATE/barrier-timeout"
					break
				fi
				sleep 0.05
				ticks=$((ticks + 1))
			done
		done
	fi
	ticks=0
	while [ ! -e "$PROBE_STATE/overlap" ] && [ ! -e "$PROBE_STATE/released" ] && [ "$ticks" -lt 40 ]; do
		sleep 0.05
		ticks=$((ticks + 1))
	done
	"$PROBE_REAL_GIT" "$@"
	code=$?
	: > "$PROBE_STATE/add-done"
	rmdir "$PROBE_STATE/inflight"
	exit "$code"
fi
exec "$PROBE_REAL_GIT" "$@"
`;

/** A repository with one commit, the stand-in `git`, and the environment that puts it first on the PATH. */
interface ProbeRepo {
	repo: string;
	state: string;
	env: Record<string, string | undefined>;
}

let root: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-worktree-registration-"));
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

async function makeRepo(): Promise<ProbeRepo> {
	const realGit = Bun.which("git");
	if (!realGit) throw new Error("git is not on PATH");
	const repo = path.join(root, "repo");
	const bin = path.join(root, "bin");
	const state = path.join(root, "state");
	await Promise.all([fs.mkdir(repo), fs.mkdir(bin), fs.mkdir(state)]);
	const git = (...args: string[]) => {
		const run = Bun.spawnSync([realGit, "-C", repo, ...args], { stderr: "pipe" });
		expect(run.exitCode, run.stderr.toString()).toBe(0);
	};
	git("init", "-q", "-b", "main");
	for (const [key, value] of [
		["user.name", "t"],
		["user.email", "t@example.com"],
		["commit.gpgsign", "false"],
		["core.autocrlf", "false"],
		["maintenance.auto", "false"],
		["gc.auto", "0"],
	]) {
		git("config", key, value);
	}
	git("commit", "-q", "--allow-empty", "-m", "base");
	await fs.writeFile(path.join(repo, "tracked.txt"), "tracked\n");
	git("add", "tracked.txt");
	git("commit", "-q", "-m", "file");
	await fs.writeFile(path.join(bin, "git"), FAKE_GIT, { mode: 0o755 });
	const env = {
		...process.env,
		PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
		PROBE_REAL_GIT: realGit,
		PROBE_STATE: state,
	};
	return { repo, state, env };
}

/** Runs the probe's `scenario` (with `extra` arguments) in a child process and returns the JSON line it printed. */
async function runProbe(probe: ProbeRepo, scenario: string, ...extra: string[]): Promise<Record<string, unknown>> {
	const child = Bun.spawn(
		[process.execPath, PROBE, scenario, probe.repo, path.join(root, "iso"), probe.state, ...extra],
		{
			cwd: path.join(import.meta.dir, "../../../.."),
			env: probe.env,
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout) as Record<string, unknown>;
}

/** The stand-in `git` never gave up waiting for its barrier: every step it waited for was asked for. */
function expectBarrierMet(probe: ProbeRepo): void {
	expect(existsSync(path.join(probe.state, "barrier-timeout"))).toBe(false);
}

describe.skipIf(process.platform === "win32")("worktree registrations of isolated runs in one repository", () => {
	it("register one at a time, so isolated starts that begin together all start", async () => {
		const probe = await makeRepo();
		expect(await runProbe(probe, "adds")).toEqual({ results: ["ok", "ok"] });
		expectBarrierMet(probe);
	}, 60_000);

	it("are not deleted while another isolated start is registering its own", async () => {
		const probe = await makeRepo();
		expect(await runProbe(probe, "detach")).toEqual({
			first: "ok",
			detach: "ok",
			addDoneAtDetach: true,
			second: "ok",
		});
		expectBarrierMet(probe);
	}, 60_000);

	it("register one at a time across omp processes, so starts in separate processes all start", async () => {
		const probe = await makeRepo();
		await fs.writeFile(path.join(probe.state, "barrier"), "requested-a requested-b\n");
		const starts = ["a", "b"].map(name => runProbe(probe, "one", name));
		// Each child has loaded the natives when it writes `ready-<name>`; `go` then starts both starts at once. The
		// children are other processes, so the files are polled: there is no event in this process to await. A child
		// that is not ready by the deadline fails the row, and `go` is never written: two starts that did not begin
		// together prove nothing.
		const ready = ["a", "b"].map(name => path.join(probe.state, `ready-${name}`));
		const deadline = Date.now() + 30_000;
		while (!ready.every(file => existsSync(file)) && Date.now() < deadline) await Bun.sleep(10);
		const missing = ready.filter(file => !existsSync(file));
		expect(missing, "children not ready within 30 s").toEqual([]);
		await fs.writeFile(path.join(probe.state, "go"), "");
		expect(await Promise.all(starts)).toEqual([{ result: "ok" }, { result: "ok" }]);
		expectBarrierMet(probe);
	}, 60_000);
});
