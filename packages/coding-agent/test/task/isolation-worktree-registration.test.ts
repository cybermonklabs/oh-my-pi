/**
 * Isolated subagents of one repository that start together each register a linked worktree in it (the rcopy backend's
 * `git worktree add`) and soon delete that registration again (`detachGitDir`). Git takes no lock there: an add reads
 * every registration and dies on one that another add is still writing, or that a detach is deleting
 * (`fatal: failed to read .git/worktrees/m/commondir: Success`), and the subagent whose add died never started.
 *
 * The `git` first on the probe process's PATH stands in for that race: a `worktree add` that starts while another is
 * still running (in any process) fails as git does, and an add stays running until another add has failed (or for a
 * hold), so two adds that may overlap do overlap.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";

const PROBE = path.join(import.meta.dir, "../fixtures/worktree-registration-probe.ts");

const FAKE_GIT = `#!/bin/sh
if [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "add" ]; then
	if ! mkdir "$PROBE_STATE/inflight" 2>/dev/null; then
		: > "$PROBE_STATE/overlap"
		echo "fatal: failed to read .git/worktrees/m/commondir: Success" >&2
		exit 128
	fi
	ticks=0
	while [ ! -e "$PROBE_STATE/overlap" ] && [ "$ticks" -lt 40 ]; do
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
	for (const args of [
		["init", "-q", "-b", "main"],
		["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "base"],
	]) {
		const git = Bun.spawnSync([realGit, "-C", repo, ...args], { stderr: "pipe" });
		expect(git.exitCode, git.stderr.toString()).toBe(0);
	}
	await fs.writeFile(path.join(repo, "tracked.txt"), "tracked\n");
	const add = Bun.spawnSync([realGit, "-C", repo, "add", "tracked.txt"], { stderr: "pipe" });
	expect(add.exitCode, add.stderr.toString()).toBe(0);
	const commit = Bun.spawnSync(
		[realGit, "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "file"],
		{ stderr: "pipe" },
	);
	expect(commit.exitCode, commit.stderr.toString()).toBe(0);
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

describe.skipIf(process.platform === "win32")("worktree registrations of isolated runs in one repository", () => {
	it("register one at a time, so isolated starts that begin together all start", async () => {
		expect(await runProbe(await makeRepo(), "adds")).toEqual({ results: ["ok", "ok"] });
	}, 60_000);

	it("are not deleted while another isolated start is registering its own", async () => {
		expect(await runProbe(await makeRepo(), "detach")).toEqual({
			first: "ok",
			detach: "ok",
			addDoneAtDetach: true,
			second: "ok",
		});
	}, 60_000);

	it("register one at a time across omp processes, so starts in separate processes all start", async () => {
		const probe = await makeRepo();
		const starts = ["a", "b"].map(name => runProbe(probe, "one", name));
		// Each child has loaded the natives when it writes `ready-<name>`; `go` then starts both starts at once. The
		// children are other processes, so the files are polled: there is no event in this process to await.
		const ready = ["a", "b"].map(name => path.join(probe.state, `ready-${name}`));
		const deadline = Date.now() + 30_000;
		while (!ready.every(file => existsSync(file)) && Date.now() < deadline) await Bun.sleep(10);
		await fs.writeFile(path.join(probe.state, "go"), "");
		expect(await Promise.all(starts)).toEqual([{ result: "ok" }, { result: "ok" }]);
	}, 60_000);
});

describe.skipIf(process.platform === "win32")("an isolated checkout of a git repository", () => {
	it("runs the post-checkout hook as git worktree add runs it", async () => {
		const { repo, env } = await makeRepo();
		const git = (...args: string[]): string => {
			const run = Bun.spawnSync([env.PROBE_REAL_GIT ?? "git", "-C", repo, ...args], { stderr: "pipe" });
			expect(run.exitCode, run.stderr.toString()).toBe(0);
			return run.stdout.toString().trim();
		};
		// An absolute hooks path: a relative one would be read from the new worktree.
		const hooks = path.join(repo, ".git", "hooks");
		await fs.mkdir(hooks, { recursive: true });
		git("config", "core.hooksPath", hooks);
		await fs.writeFile(
			path.join(hooks, "post-checkout"),
			`#!/bin/sh\nprintf '%s %s %s\\n' "$1" "$2" "$3" > post-checkout-args\n`,
			{ mode: 0o755 },
		);
		const merged = path.join(root, "iso", "m");
		await natives.isoStart(natives.IsoBackendKind.Rcopy, repo, merged);
		const head = git("rev-parse", "HEAD");
		expect(await fs.readFile(path.join(merged, "post-checkout-args"), "utf8")).toBe(
			`${"0".repeat(head.length)} ${head} 1\n`,
		);
	}, 60_000);
});
