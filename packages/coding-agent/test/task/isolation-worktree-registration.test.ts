/**
 * Isolated subagents of one repository that start together each register a linked worktree in it (the rcopy backend's
 * `git worktree add`) and soon delete that registration again (`detachGitDir`). Git takes no lock there: an add reads
 * every registration and dies on one that another add is still writing, or that a detach is deleting
 * (`fatal: failed to read .git/worktrees/m/commondir: Success`), and the subagent whose add died never started.
 *
 * The `git` first on the probe process's PATH stands in for that race: a `worktree add` that starts while another is
 * still running (in any process) fails as git does, and an add stays running until another add has failed (or for a
 * hold), so two adds that may overlap do overlap.
 *
 * The later rows hold an isolated start to what stock `git worktree add` does (with Git's repository variables set,
 * and with each kind of post-checkout hook), and to what the registration lock promises: a wait that is told who holds
 * the lock and can be cancelled, a fallback within the process that says so, a git child that dies with omp and the
 * half-written registration it leaves removed by the next start, and a failed start that leaves no registration.
 * Each start runs in a probe process because the natives read the process's own environment and PATH, and the
 * processes signal each other through files in the state dir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ownership from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { ensureIsolation, taskIsolationBaseDir } from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import { isEnoent, setWorktreesDir } from "@oh-my-pi/pi-utils";

const PROBE = path.join(import.meta.dir, "../fixtures/worktree-registration-probe.ts");

/**
 * Sets `sub` and `sub2` to git's subcommand and the word after it, past git's global options, so the stand-in `git`s
 * see a `worktree add` however their caller names the repository (`-C`, `--git-dir`, `--work-tree`, `-c`).
 */
const GIT_SUBCOMMAND = `sub= sub2= skip=
for arg in "$@"; do
	if [ -n "$skip" ]; then
		skip=
	elif [ -z "$sub" ]; then
		case $arg in
		-C | -c | --git-dir | --work-tree | --namespace) skip=1 ;;
		-*) ;;
		*) sub=$arg ;;
		esac
	else
		sub2=$arg
		break
	fi
done
`;

const FAKE_GIT = `#!/bin/sh
${GIT_SUBCOMMAND}if [ "$sub" = "worktree" ] && [ "$sub2" = "add" ]; then
	echo "add-start $PPID" >> "$PROBE_STATE/git.log"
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

/**
 * The stand-in `git` of the later rows. It logs each `worktree add` to `git.log` in the state dir as
 * `add-start <pid of the omp process that ran it>` and `add-end <that pid> <exit code>`. With PROBE_HOLD_ADD the add
 * waits that many seconds before it runs. With PROBE_PARTIAL it stops half-way, as a `git worktree add` killed while
 * it registers stops: it writes its own pid to `git-pid`, writes the registration git would (named for the base name
 * of the add's path, with the first free number appended, and its `gitdir` `<path>/.git`) with an empty `commondir`
 * (and `locked` still `initializing`), writes that name to `partial-name` and that `gitdir` to `partial-gitdir`, then
 * `entered`, and waits for `release` before it finishes that registration and exits 92.
 */
const PAUSE_GIT = `#!/bin/sh
${GIT_SUBCOMMAND}if [ "$sub" = "worktree" ] && [ "$sub2" = "add" ]; then
	echo "add-start $PPID" >> "$PROBE_STATE/git.log"
	if [ -n "\${PROBE_PARTIAL:-}" ]; then
		trap 'exit 90' TERM INT
		echo "$$" > "$PROBE_STATE/git-pid"
		# \`worktree add ... <path> <commit>\`: the path is the argument before the last.
		checkout= last=
		for arg in "$@"; do
			checkout=$last
			last=$arg
		done
		base=$(basename "$checkout")
		name=$base n=0
		while [ -e "$PROBE_REPO/.git/worktrees/$name" ]; do
			n=$((n + 1))
			name=$base$n
		done
		reg="$PROBE_REPO/.git/worktrees/$name"
		mkdir -p "$reg" "$checkout"
		echo initializing > "$reg/locked"
		echo "$checkout/.git" > "$reg/gitdir"
		echo "gitdir: $reg" > "$checkout/.git"
		echo "$PROBE_HEAD" > "$reg/HEAD"
		: > "$reg/commondir"
		echo "$name" > "$PROBE_STATE/partial-name"
		echo "$checkout/.git" > "$PROBE_STATE/partial-gitdir"
		: > "$PROBE_STATE/entered"
		n=0
		while [ ! -e "$PROBE_STATE/release" ] && [ "$n" -lt 600 ]; do
			sleep 0.05
			n=$((n + 1))
		done
		echo ../.. > "$reg/commondir"
		: > "$PROBE_STATE/partial-finished"
		exit 92
	fi
	if [ -n "\${PROBE_HOLD_ADD:-}" ]; then
		sleep "$PROBE_HOLD_ADD"
	fi
	"$PROBE_REAL_GIT" "$@"
	code=$?
	echo "add-end $PPID $code" >> "$PROBE_STATE/git.log"
	exit "$code"
fi
exec "$PROBE_REAL_GIT" "$@"
`;

/**
 * A post-checkout hook that appends one record of what it saw to PROBE_HOOK_LOG: its cwd, its three arguments,
 * GIT_DIR and GIT_WORK_TREE (`unset` when unset), the work tree git finds from its cwd, and `tracked.txt` there. With
 * PROBE_HOOK_BLOCK it then writes `hook-entered`, waits for `release` and writes `hook-left`. It exits PROBE_HOOK_EXIT
 * (0 when unset).
 */
const HOOK = `#!/bin/sh
printf '%s\\n' "$PWD|$1|$2|$3|\${GIT_DIR-unset}|\${GIT_WORK_TREE-unset}|$(git rev-parse --show-toplevel 2>&1)|$(cat tracked.txt 2>&1)" >> "\${PROBE_HOOK_LOG:-hook-log-unset}"
if [ -n "\${PROBE_HOOK_BLOCK:-}" ]; then
	: > "$PROBE_STATE/hook-entered"
	n=0
	while [ ! -e "$PROBE_STATE/release" ] && [ "$n" -lt 400 ]; do
		sleep 0.05
		n=$((n + 1))
	done
	: > "$PROBE_STATE/hook-left"
fi
exit "\${PROBE_HOOK_EXIT:-0}"
`;

/** A post-checkout hook that appends how many registrations the source holds while it runs, then exits 23. */
const COUNTING_HOOK = `#!/bin/sh
ls "$PROBE_REPO/.git/worktrees" | wc -l | tr -d ' ' >> "$PROBE_HOOK_LOG"
exit 23
`;

type Env = Record<string, string | undefined>;

/** A repository with one commit, the stand-in `git`, and the environment that puts it first on the PATH. */
interface ProbeRepo {
	repo: string;
	state: string;
	realGit: string;
	/** This process's environment without Git's repository variables, with the stand-in `git` first on its PATH. */
	env: Env;
}

/** A probe process: its pid, the process, and what it printed once it ends. */
interface ProbeChild {
	pid: number;
	process: Pick<Bun.Subprocess, "kill" | "exited" | "exitCode" | "signalCode">;
	done: Promise<ProbeRun>;
}

/** How a probe process ended, and the JSON line it printed last (null when it printed none). */
interface ProbeRun {
	exitCode: number;
	stderr: string;
	out: Record<string, unknown> | null;
}

/** A notice a start's onNotice got, `ms` after the start began. */
interface Notice {
	ms: number;
	notice: string;
}

/** What a post-checkout hook recorded through stock git (`exitCode`) or an omp start (`result`). */
interface HookRun {
	exitCode?: number;
	result?: unknown;
	records: string[];
}

let root: string;
/** The probe processes of the running row; the ones still running when it ends are killed. */
const running: ProbeChild["process"][] = [];

beforeEach(async () => {
	// Its real path: git and the hooks report real paths, and the rows compare them with paths under it.
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-worktree-registration-")));
});

afterEach(async () => {
	for (const child of running.splice(0)) {
		child.kill("SIGKILL");
		await child.exited;
	}
	await fs.rm(root, { recursive: true, force: true });
});

/** Runs the real git in `cwd` with the row's environment and `env`, and returns its exit code and output. */
function gitIn(
	probe: ProbeRepo,
	args: string[],
	env: Env = {},
	cwd = probe.repo,
): { exitCode: number; stdout: string; stderr: string } {
	const run = Bun.spawnSync([probe.realGit, "-C", cwd, ...args], {
		env: { ...probe.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

/** Runs the real git in the repository and returns its trimmed output; it must succeed. */
function git(probe: ProbeRepo, ...args: string[]): string {
	const run = gitIn(probe, args);
	expect(run.exitCode, `git ${args.join(" ")}: ${run.stderr}`).toBe(0);
	return run.stdout.trim();
}

async function makeRepo(fakeGit = FAKE_GIT): Promise<ProbeRepo> {
	const realGit = Bun.which("git");
	if (!realGit) throw new Error("git is not on PATH");
	const repo = path.join(root, "repo");
	const bin = path.join(root, "bin");
	const state = path.join(root, "state");
	await Promise.all([fs.mkdir(repo), fs.mkdir(bin), fs.mkdir(state)]);
	// Every row starts without Git's repository variables; a row that needs one sets it for its own processes.
	const local = Bun.spawnSync([realGit, "rev-parse", "--local-env-vars"], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	const localNames = local.stdout.toString().split("\n").filter(Boolean);
	if (!localNames.includes("GIT_DIR")) {
		throw new Error(
			`UNKNOWN: git rev-parse --local-env-vars named no GIT_DIR (exit ${local.exitCode}): ${local.stderr}`,
		);
	}
	const env: Env = {
		...process.env,
		PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
		PROBE_REAL_GIT: realGit,
		PROBE_STATE: state,
	};
	for (const name of localNames) delete env[name];
	const probe = { repo, state, realGit, env };
	git(probe, "init", "-q", "-b", "main");
	git(probe, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "base");
	await fs.writeFile(path.join(repo, "tracked.txt"), "tracked\n");
	git(probe, "add", "tracked.txt");
	git(probe, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "file");
	await fs.writeFile(path.join(bin, "git"), fakeGit, { mode: 0o755 });
	return probe;
}

/** Starts the probe's `scenario` (for `name`) in a child process, with `env` over the row's environment. */
function spawnProbe(probe: ProbeRepo, scenario: string, name?: string, env: Env = {}): ProbeChild {
	const child = Bun.spawn(
		[process.execPath, PROBE, scenario, probe.repo, path.join(root, "iso"), probe.state, ...(name ? [name] : [])],
		{
			cwd: path.join(import.meta.dir, "../../../.."),
			env: { ...probe.env, ...env },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	running.push(child);
	const done = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(
		([stdout, stderr, exitCode]): ProbeRun => {
			const last = stdout.trim().split("\n").at(-1);
			try {
				return { exitCode, stderr, out: last ? (JSON.parse(last) as Record<string, unknown>) : null };
			} catch {
				return { exitCode, stderr, out: { unparsed: stdout } };
			}
		},
	);
	return { pid: child.pid, process: child, done };
}

/** Runs the probe's `scenario` (for `name`) in a child process and returns the JSON line it printed. */
async function runProbe(probe: ProbeRepo, scenario: string, name?: string): Promise<Record<string, unknown>> {
	const run = await spawnProbe(probe, scenario, name).done;
	expect(run.exitCode, run.stderr).toBe(0);
	return run.out ?? {};
}

/** The result of the start a probe ran, or how the probe failed. */
function resultOf(run: ProbeRun): unknown {
	return run.out?.result ?? `probe exited ${run.exitCode}: ${run.stderr.trim()}`;
}

function noticesOf(run: ProbeRun): Notice[] {
	return (run.out?.notices as Notice[] | undefined) ?? [];
}

/**
 * Waits up to 30 s until `ready()`. The probes are other processes and tell how far they got through files, so this
 * polls on the platform clock: there is no event in this process to await. Fails early when a probe ended.
 */
async function waitUntil(what: string, ready: () => boolean, ...children: ProbeChild[]): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (!ready()) {
		const ended = children.find(child => child.process.exitCode !== null || child.process.signalCode !== null);
		if (ended) throw new Error(`a probe ended before ${what}: ${(await ended.done).stderr}`);
		if (Date.now() > deadline) throw new Error(`no ${what} within 30 s`);
		await Bun.sleep(10);
	}
}

/** The file's text, or null when it does not exist. */
async function readIfExists(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/** The lines of `git.log`, which PAUSE_GIT and FAKE_GIT write. */
function gitLog(probe: ProbeRepo): string[] {
	const file = path.join(probe.state, "git.log");
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

/** Where the probe's start of `name` checks out. */
function checkout(name: string): string {
	return path.join(root, "iso", name, "m");
}

/** The checkout each registration in the source's `.git/worktrees` names: its `gitdir` without `/.git`. */
async function registeredCheckouts(repo: string): Promise<string[]> {
	const dir = path.join(repo, ".git", "worktrees");
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const checkouts = await Promise.all(
		names.map(async name => {
			const gitdir = (await readIfExists(path.join(dir, name, "gitdir")))?.trim();
			return gitdir ? path.dirname(gitdir) : `${name} (no gitdir)`;
		}),
	);
	return checkouts.sort();
}

/**
 * Whether `pid` is a live process. A zombie has exited, even before anyone reaps it. A process that exits between the
 * open of its `/proc/<pid>/stat` and the read of it gives ESRCH, which says the same as ENOENT: it is gone.
 */
function processAlive(pid: number): boolean {
	let stat: string;
	try {
		stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		if (isEnoent(error) || (error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
	// The state follows the command name, which is in parentheses and may hold spaces or parentheses itself.
	const state = stat.charAt(stat.lastIndexOf(")") + 2);
	return state !== "Z" && state !== "X";
}

/** Installs HOOK as the repository's post-checkout hook in `local-hooks`, named by an absolute or relative path. */
async function installHook(probe: ProbeRepo, relative = false): Promise<void> {
	const hooks = path.join(probe.repo, "local-hooks");
	await fs.mkdir(hooks);
	await fs.writeFile(path.join(hooks, "post-checkout"), HOOK, { mode: 0o755 });
	git(probe, "config", "core.hooksPath", relative ? "local-hooks" : hooks);
}

/** The records HOOK appended to `log`, with `checkout` written `<checkout>`. */
async function hookRecords(log: string, checkout: string): Promise<string[]> {
	const text = (await readIfExists(log)) ?? "";
	return text
		.split("\n")
		.filter(Boolean)
		.map(line => line.replaceAll(checkout, "<checkout>"));
}

/** The record HOOK makes when stock `git worktree add` runs it for a new checkout of HEAD. */
function stockRecord(probe: ProbeRepo): string {
	const head = git(probe, "rev-parse", "HEAD");
	return `<checkout>|${"0".repeat(head.length)}|${head}|1|unset|unset|<checkout>|tracked`;
}

/** Runs the repository's post-checkout hook through stock `git worktree add` of HEAD into `oracle`, with `env`. */
async function stockHook(probe: ProbeRepo, env: Env = {}): Promise<HookRun> {
	const oracle = path.join(root, "oracle");
	const log = path.join(probe.state, "hook-stock");
	const add = gitIn(probe, ["worktree", "add", "--detach", oracle, "HEAD"], { ...env, PROBE_HOOK_LOG: log });
	return { exitCode: add.exitCode, records: await hookRecords(log, oracle) };
}

/** Runs the repository's post-checkout hook through stock git, then through an omp start in a probe, with `env`. */
async function hookUnderBoth(probe: ProbeRepo, env: Env = {}): Promise<{ stock: HookRun; omp: HookRun }> {
	const stock = await stockHook(probe, env);
	const log = path.join(probe.state, "hook-omp");
	const run = await spawnProbe(probe, "start", "a", { ...env, PROBE_HOOK_LOG: log }).done;
	return { stock, omp: { result: resultOf(run), records: await hookRecords(log, checkout("a")) } };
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

describe.skipIf(process.platform === "win32")("an isolated start from an omp process with GIT_DIR set", () => {
	it("keeps the source's unstaged edit when GIT_DIR and GIT_WORK_TREE name the source, as git worktree add does", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		const tracked = path.join(probe.repo, "tracked.txt");
		const edit = "unstaged edit of the source\n";
		await fs.writeFile(tracked, edit);
		const env = { GIT_DIR: path.join(probe.repo, ".git"), GIT_WORK_TREE: probe.repo };
		const oracle = path.join(root, "oracle");
		const stock = gitIn(probe, ["worktree", "add", "--detach", oracle, "HEAD"], env);
		// Control: stock git under the same environment checks out the commit and leaves the edit in the source.
		const control = {
			exitCode: stock.exitCode,
			source: await readIfExists(tracked),
			oracle: await readIfExists(path.join(oracle, "tracked.txt")),
		};
		const run = await spawnProbe(probe, "start", "a", env).done;
		expect({ control, source: await readIfExists(tracked) }, `omp start: ${resultOf(run)}`).toEqual({
			control: { exitCode: 0, source: edit, oracle: "tracked\n" },
			source: edit,
		});
	}, 60_000);

	it("keeps the source's staged version that differs from its working copy when GIT_DIR names the source", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		const tracked = path.join(probe.repo, "tracked.txt");
		await fs.writeFile(tracked, "staged version\n");
		git(probe, "add", "tracked.txt");
		await fs.writeFile(tracked, "working copy\n");
		const source = async () => ({ staged: git(probe, "show", ":tracked.txt"), working: await readIfExists(tracked) });
		const env = { GIT_DIR: path.join(probe.repo, ".git") };
		const oracle = path.join(root, "oracle");
		const stock = gitIn(probe, ["worktree", "add", "--detach", oracle, "HEAD"], env);
		// Control: stock git under the same environment keeps both versions.
		const control = {
			exitCode: stock.exitCode,
			...(await source()),
			oracle: await readIfExists(path.join(oracle, "tracked.txt")),
		};
		const run = await spawnProbe(probe, "start", "a", env).done;
		expect({ control, source: await source() }, `omp start: ${resultOf(run)}`).toEqual({
			control: { exitCode: 0, staged: "staged version", working: "working copy\n", oracle: "tracked\n" },
			source: { staged: "staged version", working: "working copy\n" },
		});
	}, 60_000);

	it("checks out the source's live tree as it does without them when GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE name the source", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		const tracked = path.join(probe.repo, "tracked.txt");
		await fs.writeFile(tracked, "staged version\n");
		git(probe, "add", "tracked.txt");
		await fs.writeFile(tracked, "working copy\n");
		await fs.writeFile(path.join(probe.repo, "untracked.txt"), "untracked\n");
		const checkedOut = async (run: ProbeRun, dir: string) => {
			const staged = gitIn(probe, ["show", ":tracked.txt"], {}, dir);
			return {
				result: resultOf(run),
				working: await readIfExists(path.join(dir, "tracked.txt")),
				staged:
					staged.exitCode === 0 ? staged.stdout.trim() : `git show exited ${staged.exitCode}: ${staged.stderr}`,
				untracked: await readIfExists(path.join(dir, "untracked.txt")),
			};
		};
		// Control: the same start from a process without Git's repository variables.
		const plain = await checkedOut(await spawnProbe(probe, "start", "plain").done, checkout("plain"));
		// GIT_INDEX_FILE as well: a git that names its repository with --git-dir and --work-tree still reads it.
		const env = {
			GIT_DIR: path.join(probe.repo, ".git"),
			GIT_WORK_TREE: probe.repo,
			GIT_INDEX_FILE: path.join(probe.repo, ".git", "index"),
		};
		const withGitDir = await checkedOut(await spawnProbe(probe, "start", "a", env).done, checkout("a"));
		const mirror = { result: "ok", working: "working copy\n", staged: "staged version", untracked: "untracked\n" };
		expect({
			plain,
			withGitDir,
			source: { working: await readIfExists(tracked), staged: git(probe, "show", ":tracked.txt") },
		}).toEqual({
			plain: mirror,
			withGitDir: mirror,
			source: { working: "working copy\n", staged: "staged version" },
		});
	}, 60_000);
});

describe.skipIf(process.platform === "win32")("the post-checkout hook of an isolated checkout", () => {
	for (const [hooksPath, label] of [
		["absolute", "an absolute core.hooksPath"],
		["tracked", "a relative core.hooksPath that the repository tracks"],
		["source-only", "a relative core.hooksPath present only in the source checkout"],
	] as const) {
		it(`runs once, as git worktree add runs it, from ${label}`, async () => {
			const probe = await makeRepo(PAUSE_GIT);
			await installHook(probe, hooksPath !== "absolute");
			if (hooksPath === "tracked") {
				git(probe, "add", "local-hooks/post-checkout");
				git(probe, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "hooks");
			}
			const { stock, omp } = await hookUnderBoth(probe);
			// Control: stock git ran the hook once, in the new checkout, with GIT_DIR and GIT_WORK_TREE unset.
			expect(stock).toEqual({ exitCode: 0, records: [stockRecord(probe)] });
			expect(omp).toEqual({ result: "ok", records: stock.records });
		}, 60_000);
	}

	it("runs with GIT_DIR and GIT_WORK_TREE unset when the omp process has them set to the source", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		await installHook(probe);
		const { stock, omp } = await hookUnderBoth(probe, {
			GIT_DIR: path.join(probe.repo, ".git"),
			GIT_WORK_TREE: probe.repo,
		});
		// Control: stock git under the same environment unsets both for the hook, which finds the new checkout.
		expect(stock).toEqual({ exitCode: 0, records: [stockRecord(probe)] });
		expect(omp).toEqual({ result: "ok", records: stock.records });
	}, 60_000);

	it("fails the start naming exit 23 when the hook exits 23, after running it once as git worktree add does", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		await installHook(probe);
		const { stock, omp } = await hookUnderBoth(probe, { PROBE_HOOK_EXIT: "23" });
		// Control: stock git ran the hook once and exits with its code.
		expect(stock).toEqual({ exitCode: 23, records: [stockRecord(probe)] });
		expect({ ...omp, namesExit23: /\bexit\D{0,12}23\b/i.test(String(omp.result)) }).toEqual({
			result: expect.stringMatching(/^failed: /),
			records: stock.records,
			namesExit23: true,
		});
	}, 60_000);

	it("runs outside the registration lock, so a hook that blocks holds up no other start of the repository", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		await installHook(probe);
		const stock = await stockHook(probe);
		expect(stock).toEqual({ exitCode: 0, records: [stockRecord(probe)] });
		const logs = { a: path.join(probe.state, "hook-a"), b: path.join(probe.state, "hook-b") };
		const a = spawnProbe(probe, "start", "a", { PROBE_HOOK_BLOCK: "1", PROBE_HOOK_LOG: logs.a });
		const b = spawnProbe(probe, "start", "b", { PROBE_WAIT_GO: "1", PROBE_HOOK_LOG: logs.b });
		try {
			await waitUntil("hook of a that blocks", () => existsSync(path.join(probe.state, "hook-entered")), a);
			await waitUntil("ready-b", () => existsSync(path.join(probe.state, "ready-b")), b);
			await fs.writeFile(path.join(probe.state, "go-b"), "");
			const rb = await b.done;
			const hookOfAStillBlocked = !existsSync(path.join(probe.state, "hook-left"));
			await fs.writeFile(path.join(probe.state, "release"), "");
			const ra = await a.done;
			expect({
				b: { result: resultOf(rb), records: await hookRecords(logs.b, checkout("b")) },
				hookOfAStillBlocked,
				a: { result: resultOf(ra), records: await hookRecords(logs.a, checkout("a")) },
			}).toEqual({
				b: { result: "ok", records: stock.records },
				hookOfAStillBlocked: true,
				a: { result: "ok", records: stock.records },
			});
		} finally {
			await fs.writeFile(path.join(probe.state, "release"), "");
		}
	}, 60_000);
});

describe.skipIf(process.platform === "win32")("a start behind another omp process's registration lock", () => {
	/**
	 * Starts `a` and `b` of the repository in two probe processes. `a`'s `git worktree add` is held 8 s, while `a`
	 * holds the registration lock; `b` begins once that add has begun. Returns both runs, both pids, the git log when
	 * `b` ended, and the git log at the end. Real time throughout: the rows measure how long another process waits on
	 * an OS lock, which no fake timer reaches.
	 */
	async function behindHeldLock(probe: ProbeRepo, envOfB: Env = {}) {
		const a = spawnProbe(probe, "start", "a", { PROBE_WAIT_GO: "1", PROBE_HOLD_ADD: "8" });
		const b = spawnProbe(probe, "start", "b", { ...envOfB, PROBE_WAIT_GO: "1" });
		const ready = (name: string): boolean => existsSync(path.join(probe.state, `ready-${name}`));
		await waitUntil("ready-a and ready-b", () => ready("a") && ready("b"), a, b);
		await fs.writeFile(path.join(probe.state, "go-a"), "");
		await waitUntil("git worktree add of a", () => gitLog(probe).includes(`add-start ${a.pid}`), a);
		await fs.writeFile(path.join(probe.state, "go-b"), "");
		const runOfB = await b.done;
		const logWhenBEnded = gitLog(probe);
		const runOfA = await a.done;
		return { a: runOfA, b: runOfB, pidOfA: a.pid, pidOfB: b.pid, logWhenBEnded, log: gitLog(probe) };
	}

	it("is told once, 5 s into its wait, which process holds the lock, and then starts", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		const run = await behindHeldLock(probe);
		const notices = noticesOf(run.b);
		const settledMs = Number(run.b.out?.settledMs);
		const first = notices[0];
		expect(
			{
				a: resultOf(run.a),
				b: resultOf(run.b),
				// Control: `b` waited for `a`: its add began after `a`'s add ended.
				addOfBAfterAddOfA:
					run.log.indexOf(`add-end ${run.pidOfA} 0`) >= 0 &&
					run.log.indexOf(`add-end ${run.pidOfA} 0`) < run.log.indexOf(`add-start ${run.pidOfB}`),
				notices: notices.map(notice => notice.notice),
				firstNoticeAtLeast5sIn: first !== undefined && first.ms >= 5_000,
				firstNoticeBeforeStarted: first !== undefined && first.ms < settledMs,
			},
			JSON.stringify({ notices, settledMs }),
		).toEqual({
			a: "ok",
			b: "ok",
			addOfBAfterAddOfA: true,
			notices: [expect.stringContaining(`held by pid ${run.pidOfA}`)],
			firstNoticeAtLeast5sIn: true,
			firstNoticeBeforeStarted: true,
		});
	}, 60_000);

	it("is cancelled by its AbortSignal within about 1 s, before its git worktree add runs, leaving no registration", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		const run = await behindHeldLock(probe, { PROBE_ABORT_MS: "1000" });
		const abortMs = run.b.out?.abortMs;
		const settledMs = Number(run.b.out?.settledMs);
		expect(
			{
				a: resultOf(run.a),
				b: resultOf(run.b),
				// Control: `a` still held the lock when `b` ended (its add had not ended), so `b` ended in the wait.
				addOfAStillRunningWhenBEnded: !run.logWhenBEnded.includes(`add-end ${run.pidOfA} 0`),
				rejectedWithin1500msOfAbort: typeof abortMs === "number" && settledMs - abortMs <= 1_500,
				addOfBRan: run.log.includes(`add-start ${run.pidOfB}`),
				registered: await registeredCheckouts(probe.repo),
			},
			JSON.stringify({ abortMs, settledMs }),
		).toEqual({
			a: "ok",
			b: expect.stringMatching(/^failed: .*WorktreeRegistrationLockCancelled/),
			addOfAStillRunningWhenBEnded: true,
			rejectedWithin1500msOfAbort: true,
			addOfBRan: false,
			registered: [checkout("a")],
		});
	}, 60_000);
});

describe.skipIf(process.platform === "win32")("a repository whose registration lock file cannot be made", () => {
	it("still registers one start at a time within the process, and says once that the lock holds only there", async () => {
		const probe = await makeRepo();
		const gitDir = path.join(probe.repo, ".git");
		// git registers in `.git/worktrees`, made beforehand and writable; `.git` itself takes no new file.
		await fs.mkdir(path.join(gitDir, "worktrees"));
		await fs.chmod(gitDir, 0o555);
		try {
			// Control: as root a file can still be made in a mode-0555 directory, and this row would see no fallback.
			const canaryMade = await fs.writeFile(path.join(gitDir, "omp-row-canary"), "").then(
				() => true,
				() => false,
			);
			if (canaryMade) {
				throw new Error(
					`UNKNOWN: a file could still be made in the mode-0555 ${gitDir} (uid ${process.getuid?.()}), so this row cannot keep the lock file from being made`,
				);
			}
			const run = await spawnProbe(probe, "pair").done;
			const report: Record<string, unknown> = {
				...(run.out ?? { exitCode: run.exitCode, stderr: run.stderr }),
				// Control: the stand-in git saw both adds, so it could have seen them overlap.
				adds: gitLog(probe).filter(line => line.startsWith("add-start ")).length,
			};
			expect(report).toEqual({
				results: ["ok", "ok"],
				notices: [expect.stringContaining("within this process only")],
				adds: 2,
			});
		} finally {
			await fs.chmod(gitDir, 0o755);
		}
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("an omp process killed while its git worktree add registers", () => {
	it("takes its git child with it, and the next start removes the registration that git left half-written", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		const a = spawnProbe(probe, "start", "a", {
			PROBE_PARTIAL: "1",
			PROBE_REPO: probe.repo,
			PROBE_HEAD: git(probe, "rev-parse", "HEAD"),
		});
		let pidOfGit = 0;
		try {
			await waitUntil("half-written registration", () => existsSync(path.join(probe.state, "entered")), a);
			pidOfGit = Number(await fs.readFile(path.join(probe.state, "git-pid"), "utf8"));
			// The registration git was writing, as `gitdir` names its checkout: the next start registers its own under the
			// same name once that one is gone, so the name alone does not tell them apart.
			const partialName = (await fs.readFile(path.join(probe.state, "partial-name"), "utf8")).trim();
			const partial = path.join(probe.repo, ".git", "worktrees", partialName);
			const partialGitdir = (await fs.readFile(path.join(probe.state, "partial-gitdir"), "utf8")).trim();
			const partialThere = async () => (await readIfExists(path.join(partial, "gitdir")))?.trim() === partialGitdir;
			// Controls: the paused git reads as alive, and its half-written registration as there, before the kill.
			const aliveBeforeKill = processAlive(pidOfGit);
			const partialBeforeKill = await partialThere();
			a.process.kill("SIGKILL");
			await a.process.exited;
			// Real time: the row measures how soon the git child dies after omp, which no fake timer reaches.
			const killedAt = Date.now();
			while (processAlive(pidOfGit) && Date.now() - killedAt < 2_000) await Bun.sleep(20);
			const goneWithin2s = !processAlive(pidOfGit);
			const next = await spawnProbe(probe, "start", "b").done;
			expect({
				aliveBeforeKill,
				partialBeforeKill,
				goneWithin2s,
				next: resultOf(next),
				notices: noticesOf(next).map(notice => notice.notice),
				partialLeft: await partialThere(),
			}).toEqual({
				aliveBeforeKill: true,
				partialBeforeKill: true,
				goneWithin2s: true,
				next: "ok",
				notices: [expect.stringContaining("removed the incomplete worktree registration")],
				partialLeft: false,
			});
		} finally {
			await fs.writeFile(path.join(probe.state, "release"), "");
			// A git child that outlived omp finishes once released; the cleanup waits for it.
			const deadline = Date.now() + 5_000;
			while (pidOfGit > 0 && processAlive(pidOfGit) && Date.now() < deadline) await Bun.sleep(20);
		}
	}, 60_000);
});

describe.skipIf(process.platform === "win32")("a half-written registration that no omp process's intent names", () => {
	it("stays, and the starts of one omp process say so once, as stock git worktree add leaves it", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		// Written by hand, as a `git worktree add` run outside omp (which takes no lock) leaves one while it registers:
		// `locked` still `initializing` and no `HEAD` yet. Git adds past a registration without `HEAD` (not past one
		// with an empty `commondir`), so the starts can succeed and the row sees what they do with it.
		const outside = path.join(probe.repo, ".git", "worktrees", "outside");
		const outsideCheckout = path.join(root, "outside");
		await fs.mkdir(outside, { recursive: true });
		await fs.mkdir(outsideCheckout);
		await fs.writeFile(path.join(outside, "locked"), "initializing\n");
		await fs.writeFile(path.join(outside, "gitdir"), `${path.join(outsideCheckout, ".git")}\n`);
		await fs.writeFile(path.join(outside, "commondir"), "../..\n");
		await fs.writeFile(path.join(outsideCheckout, ".git"), `gitdir: ${outside}\n`);
		const written = (await fs.readdir(outside)).sort();
		const run = await spawnProbe(probe, "pair").done;
		const afterStarts = existsSync(outside) ? (await fs.readdir(outside)).sort() : null;
		// Control: stock git adds past the same registration and leaves it as it was.
		const stock = gitIn(probe, ["worktree", "add", "--detach", path.join(root, "stock"), "HEAD"]);
		const report: Record<string, unknown> = {
			...(run.out ?? { exitCode: run.exitCode, stderr: run.stderr }),
			afterStarts,
			stock: { exitCode: stock.exitCode, after: existsSync(outside) ? (await fs.readdir(outside)).sort() : null },
		};
		expect(report).toEqual({
			results: ["ok", "ok"],
			notices: [
				expect.stringMatching(/^left the incomplete worktree registration \S*\/worktrees\/outside\b.* alone/),
			],
			afterStarts: written,
			stock: { exitCode: 0, after: written },
		});
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("a half-written registration whose writer's pid names a process", () => {
	it("stays while its writer runs, and goes once its pid names a process that started at another time", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		// What an omp process killed while it registered `killed` leaves: the registration, half-written (`locked`
		// still `initializing`, no `HEAD` yet; git adds past it), and its intent in the common dir (the registration's
		// name, the writer's pid and that pid's start time in clock ticks since boot, the checkout). The intent is
		// written by hand, as no row can make the system give a dead writer's pid to another process. The pid is this
		// test process's, which runs throughout: only the start time tells whether it is the writer.
		const killed = path.join(probe.repo, ".git", "worktrees", "killed");
		const target = path.join(root, "killed");
		await fs.mkdir(killed, { recursive: true });
		await fs.mkdir(target);
		await fs.writeFile(path.join(killed, "locked"), "initializing\n");
		await fs.writeFile(path.join(killed, "gitdir"), `${path.join(target, ".git")}\n`);
		await fs.writeFile(path.join(killed, "commondir"), "../..\n");
		await fs.writeFile(path.join(target, ".git"), `gitdir: ${killed}\n`);
		// The fields after the command (it may hold spaces and parentheses): the state first, the start time 20th.
		const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 1);
		const ownStart = Number(fields.trim().split(/\s+/)[19]);
		const intend = (start: number) =>
			fs.writeFile(
				path.join(probe.repo, ".git", "omp-worktree-registrations.intent"),
				`killed\n${process.pid}\n${start}\n${target}\n`,
			);
		const startOf = async (name: string) => {
			const run = await spawnProbe(probe, "start", name).done;
			const notices = noticesOf(run).map(notice => notice.notice);
			return { result: resultOf(run), notices, left: existsSync(killed) };
		};
		// Control: the same intent naming this process as it runs, a live writer, keeps the registration.
		await intend(ownStart);
		const live = await startOf("a");
		await intend(ownStart + 1);
		const reused = await startOf("b");
		expect({ ownStart: Number.isSafeInteger(ownStart) && ownStart > 0, live, reused }).toEqual({
			ownStart: true,
			live: {
				result: "ok",
				notices: [
					expect.stringMatching(/^left the incomplete worktree registration \S*\/worktrees\/killed\b.* alone/),
				],
				left: true,
			},
			reused: {
				result: "ok",
				notices: [expect.stringContaining("removed the incomplete worktree registration")],
				left: false,
			},
		});
	}, 60_000);
});

describe.skipIf(process.platform === "win32")("an isolated start that fails after it registered", () => {
	it("leaves no registration in the source when ensureIsolation rejects, each time it fails", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		await fs.writeFile(path.join(probe.repo, ".git", "hooks", "post-checkout"), COUNTING_HOOK, { mode: 0o755 });
		const log = path.join(probe.state, "registrations-while-hook-ran");
		const env = { OMP_WORKTREE_DIR: path.join(root, "wt"), PROBE_REPO: probe.repo, PROBE_HOOK_LOG: log };
		const attempts: { result: unknown; registrationsAfter: number }[] = [];
		for (const id of ["failing-1", "failing-2"]) {
			const run = await spawnProbe(probe, "ensure", id, env).done;
			attempts.push({ result: resultOf(run), registrationsAfter: (await registeredCheckouts(probe.repo)).length });
		}
		const failed = { result: expect.stringMatching(/^failed: /), registrationsAfter: 0 };
		expect({
			attempts,
			// Control: each start had registered when its hook ran, and the hook counted that registration.
			registrationsWhileHookRan: ((await readIfExists(log)) ?? "").split("\n").filter(Boolean),
		}).toEqual({ attempts: [failed, failed], registrationsWhileHookRan: ["1", "1"] });
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("a dead omp writer's registration that cannot be removed", () => {
	it("keeps the writer's intent through a start that cannot remove it, and the next start that can removes it", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		const writer = spawnProbe(probe, "start", "a", {
			PROBE_PARTIAL: "1",
			PROBE_REPO: probe.repo,
			PROBE_HEAD: git(probe, "rev-parse", "HEAD"),
		});
		const intentFile = path.join(probe.repo, ".git", "omp-worktree-registrations.intent");
		// The first two lines of the intent: the registration's name and its writer's pid.
		const intentNames = async () => ((await readIfExists(intentFile)) ?? "").split("\n").slice(0, 2);
		let pidOfGit = 0;
		let partial = "";
		try {
			await waitUntil("half-written registration", () => existsSync(path.join(probe.state, "entered")), writer);
			pidOfGit = Number(await fs.readFile(path.join(probe.state, "git-pid"), "utf8"));
			const name = (await fs.readFile(path.join(probe.state, "partial-name"), "utf8")).trim();
			partial = path.join(probe.repo, ".git", "worktrees", name);
			const partialGitdir = (await fs.readFile(path.join(probe.state, "partial-gitdir"), "utf8")).trim();
			const partialThere = async () => (await readIfExists(path.join(partial, "gitdir")))?.trim() === partialGitdir;
			const writersIntent = await intentNames();
			writer.process.kill("SIGKILL");
			await writer.process.exited;
			await waitUntil("git writer exit", () => !processAlive(pidOfGit));
			// The registration's files cannot be removed while its dir is not writable (the row runs unprivileged).
			const canary = path.join(partial, "unlink-canary");
			await fs.writeFile(canary, "");
			await fs.chmod(partial, 0o555);
			const denied = await fs.unlink(canary).then(
				() => "removed",
				(error: NodeJS.ErrnoException) => error.code,
			);
			const blocked = await spawnProbe(probe, "start", "b").done;
			const afterBlocked = { partial: await partialThere(), intent: await intentNames() };
			await fs.chmod(partial, 0o755);
			const next = await spawnProbe(probe, "start", "c").done;
			expect({
				writersIntent,
				denied,
				blocked: noticesOf(blocked).map(notice => notice.notice),
				afterBlocked,
				next: resultOf(next),
				nextNotices: noticesOf(next).map(notice => notice.notice),
				partialLeft: await partialThere(),
				intentLeft: existsSync(intentFile),
			}).toEqual({
				writersIntent: [name, String(writer.pid)],
				denied: "EACCES",
				blocked: [
					expect.stringMatching(/^cannot remove the incomplete worktree registration \S*\/worktrees\/\S+ \(/),
				],
				afterBlocked: { partial: true, intent: [name, String(writer.pid)] },
				next: "ok",
				nextNotices: [expect.stringContaining("removed the incomplete worktree registration")],
				partialLeft: false,
				intentLeft: false,
			});
		} finally {
			await fs.writeFile(path.join(probe.state, "release"), "");
			if (partial && existsSync(partial)) await fs.chmod(partial, 0o755);
			// A git child that outlived omp finishes once released; the cleanup waits for it. Real time: that process
			// is not this one's child, so no exit event reaches this process.
			const deadline = Date.now() + 5_000;
			while (pidOfGit > 0 && processAlive(pidOfGit) && Date.now() < deadline) await Bun.sleep(20);
		}
	}, 60_000);
});

describe.skipIf(process.platform === "win32")("a half-written registration that git worktree add dies on", () => {
	it("is told to each start of one omp process whose add dies on it, also when its look was not due", async () => {
		const probe = await makeRepo(PAUSE_GIT);
		// Written by hand, as a `git worktree add` run outside omp leaves one while it registers: `commondir` still
		// empty, which every `git worktree add` of the repository dies on.
		const outside = path.join(probe.repo, ".git", "worktrees", "outside");
		const outsideCheckout = path.join(root, "outside");
		await fs.mkdir(outside, { recursive: true });
		await fs.mkdir(outsideCheckout);
		await fs.writeFile(path.join(outside, "locked"), "initializing\n");
		await fs.writeFile(path.join(outside, "gitdir"), `${path.join(outsideCheckout, ".git")}\n`);
		await fs.writeFile(path.join(outside, "HEAD"), `${git(probe, "rev-parse", "HEAD")}\n`);
		await fs.writeFile(path.join(outside, "commondir"), "");
		// Both starts of the pair take the lock within the look's interval: only the first one's look runs.
		const run = await spawnProbe(probe, "pair").done;
		// Control: stock git dies on the same registration.
		const stock = gitIn(probe, ["worktree", "add", "--detach", path.join(root, "stock"), "HEAD"]);
		const told = expect.stringMatching(
			/^left the incomplete worktree registration \S*\/worktrees\/outside \(commondir is empty\) alone/,
		);
		const failed = expect.stringMatching(/^failed: git worktree add /);
		const report: Record<string, unknown> = {
			...(run.out ?? { exitCode: run.exitCode, stderr: run.stderr }),
			stockFailed: stock.exitCode !== 0,
		};
		expect(report).toEqual({ results: [failed, failed], notices: [told, told], stockFailed: true });
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")(
	"reader probe: a dead omp writer's registration a start cannot read",
	() => {
		for (const [label, target, mode] of [
			["control: its dir taken read-only (0o555)", "admin", 0o555],
			["its dir without search permission (0o444)", "admin", 0o444],
			["the worktrees dir without search permission (0o644)", "worktrees", 0o644],
		] as const) {
			it(`keeps the writer's intent while ${label}, and the next start after the permission is back removes it`, async () => {
				const probe = await makeRepo(PAUSE_GIT);
				const writer = spawnProbe(probe, "start", "a", {
					PROBE_PARTIAL: "1",
					PROBE_REPO: probe.repo,
					PROBE_HEAD: git(probe, "rev-parse", "HEAD"),
				});
				const intentFile = path.join(probe.repo, ".git", "omp-worktree-registrations.intent");
				const intentNames = async () => ((await readIfExists(intentFile)) ?? "").split("\n").slice(0, 2);
				let pidOfGit = 0;
				let chmodded = "";
				try {
					await waitUntil(
						"half-written registration",
						() => existsSync(path.join(probe.state, "entered")),
						writer,
					);
					pidOfGit = Number(await fs.readFile(path.join(probe.state, "git-pid"), "utf8"));
					const name = (await fs.readFile(path.join(probe.state, "partial-name"), "utf8")).trim();
					const partial = path.join(probe.repo, ".git", "worktrees", name);
					const partialGitdir = (await fs.readFile(path.join(probe.state, "partial-gitdir"), "utf8")).trim();
					const writersIntent = await intentNames();
					writer.process.kill("SIGKILL");
					await writer.process.exited;
					await waitUntil("git writer exit", () => !processAlive(pidOfGit));
					chmodded = target === "admin" ? partial : path.dirname(partial);
					await fs.chmod(chmodded, mode);
					// Control: the permission is taken away (the row runs unprivileged).
					const headStat = await fs.stat(path.join(partial, "HEAD")).then(
						() => "readable",
						(error: NodeJS.ErrnoException) => error.code,
					);
					const blocked = await spawnProbe(probe, "start", "b").done;
					const afterBlocked = await intentNames();
					await fs.chmod(chmodded, 0o755);
					chmodded = "";
					const partialAfterRestore = (await readIfExists(path.join(partial, "gitdir")))?.trim() === partialGitdir;
					const next = await spawnProbe(probe, "start", "c").done;
					const observed = {
						headStat,
						blocked: resultOf(blocked),
						blockedNotices: noticesOf(blocked).map(notice => notice.notice),
						afterBlocked,
						partialAfterRestore,
						next: resultOf(next),
						nextNotices: noticesOf(next).map(notice => notice.notice),
						partialLeft: (await readIfExists(path.join(partial, "gitdir")))?.trim() === partialGitdir,
						intentLeft: existsSync(intentFile),
					};
					console.log("READER-UNREADABLE", label, JSON.stringify(observed));
					expect(
						{ writersIntent, headStat },
						"control: the writer's intent was written and the permission is taken away",
					).toEqual({
						writersIntent: [name, String(writer.pid)],
						headStat: mode === 0o555 ? "readable" : "EACCES",
					});
					expect({
						afterBlocked: observed.afterBlocked,
						partialAfterRestore,
						next: observed.next,
						partialLeft: observed.partialLeft,
						intentLeft: observed.intentLeft,
					}).toEqual({
						afterBlocked: [name, String(writer.pid)],
						partialAfterRestore: true,
						next: "ok",
						partialLeft: false,
						intentLeft: false,
					});
				} finally {
					if (chmodded) await fs.chmod(chmodded, 0o755);
					await fs.writeFile(path.join(probe.state, "release"), "");
					const deadline = Date.now() + 5_000;
					while (pidOfGit > 0 && processAlive(pidOfGit) && Date.now() < deadline) await Bun.sleep(20);
				}
			}, 60_000);
		}
	},
);

/**
 * A holder removes a half-written registration only where it reads that the registration is the one the dead writer's
 * intent names. Its `gitdir` is that record: where the record, or a checkout one of the two names, cannot be read, the
 * holder removes nothing, keeps the intent and says so, and a later start reads it again. The two controls are the
 * readings that do answer: a `gitdir` that names another checkout (nothing of this intent's to remove) and one that
 * names this intent's checkout through a symlink (removed).
 */
describe.skipIf(process.platform !== "linux")(
	"a dead omp writer's registration a start cannot read the owner of",
	() => {
		for (const state of [
			"control: its gitdir names another checkout",
			"control: its gitdir names this checkout through a symlink",
			"its gitdir cannot be read",
			"the checkout its gitdir names cannot be reached",
			"the record of what is being written cannot be read",
			"the checkout it belongs to is gone",
		] as const) {
			it(`keeps what it cannot read where ${state}`, async () => {
				const probe = await makeRepo(PAUSE_GIT);
				const writer = spawnProbe(probe, "start", "a", {
					PROBE_PARTIAL: "1",
					PROBE_REPO: probe.repo,
					PROBE_HEAD: git(probe, "rev-parse", "HEAD"),
				});
				let pidOfGit = 0;
				let blockedPath = "";
				let blockedMode = 0;
				try {
					await waitUntil(
						"half-written registration",
						() => existsSync(path.join(probe.state, "entered")),
						writer,
					);
					pidOfGit = Number(await fs.readFile(path.join(probe.state, "git-pid"), "utf8"));
					const name = (await fs.readFile(path.join(probe.state, "partial-name"), "utf8")).trim();
					const admin = path.join(probe.repo, ".git", "worktrees", name);
					const gitdir = path.join(admin, "gitdir");
					const intentFile = path.join(probe.repo, ".git", "omp-worktree-registrations.intent");
					const intentNames = async () => ((await readIfExists(intentFile)) ?? "").split("\n").slice(0, 2);
					const ownCheckout = path.dirname((await fs.readFile(gitdir, "utf8")).trim());
					const writersIntent = await intentNames();
					writer.process.kill("SIGKILL");
					await writer.process.exited;
					await waitUntil("git writer exit", () => !processAlive(pidOfGit));
					// A later add can reuse the name, so this file, not the name, says the original registration is there.
					const original = path.join(admin, "original-registration");
					await fs.writeFile(original, String(writer.pid));
					const originalThere = async () => (await readIfExists(original)) === String(writer.pid);
					/** Takes every permission from `file`, with the control that the read it blocks now fails. */
					const block = async (file: string, read: () => Promise<unknown>) => {
						blockedPath = file;
						blockedMode = (await fs.stat(file)).mode & 0o777;
						await fs.chmod(file, 0);
						await expect(read(), "control: the read is blocked").rejects.toMatchObject({ code: "EACCES" });
					};
					const restore = async () => {
						if (blockedPath && existsSync(blockedPath)) await fs.chmod(blockedPath, blockedMode);
						blockedPath = "";
					};
					const other = path.join(root, "other-checkout");
					const aliasParent = path.join(root, "alias-parent");
					const alias = path.join(aliasParent, "checkout");
					if (state.endsWith("names another checkout") || state === "its gitdir cannot be read") {
						await fs.mkdir(other, { recursive: true });
						await fs.writeFile(gitdir, `${path.join(other, ".git")}\n`);
						expect(await fs.realpath(other)).not.toBe(await fs.realpath(ownCheckout));
						if (state === "its gitdir cannot be read") await block(gitdir, () => fs.readFile(gitdir));
					} else if (
						state.endsWith("through a symlink") ||
						state === "the checkout its gitdir names cannot be reached"
					) {
						await fs.mkdir(aliasParent, { recursive: true });
						await fs.symlink(ownCheckout, alias, "dir");
						await fs.writeFile(gitdir, `${path.join(alias, ".git")}\n`);
						expect(await fs.realpath(alias)).toBe(await fs.realpath(ownCheckout));
						if (state !== "control: its gitdir names this checkout through a symlink") {
							await block(aliasParent, () => fs.stat(alias));
						}
					} else if (state === "the record of what is being written cannot be read") {
						await block(intentFile, () => fs.readFile(intentFile));
					} else {
						await fs.rm(ownCheckout, { recursive: true });
						await expect(fs.stat(ownCheckout), "control: the checkout is gone").rejects.toMatchObject({
							code: "ENOENT",
						});
					}
					const blocked = await spawnProbe(probe, "start", "b").done;
					const keptOriginal = await originalThere();
					// After the permission is back, so that the row reads the record itself and not the block on it.
					await restore();
					const afterBlocked = await intentNames();
					const next = await spawnProbe(probe, "start", "c").done;
					const observed = {
						afterBlocked,
						keptOriginal,
						blocked: resultOf(blocked),
						blockedNotices: noticesOf(blocked).map(notice => notice.notice),
						next: resultOf(next),
						originalLeft: await originalThere(),
					};
					console.log("READER-OWNERSHIP", state, JSON.stringify(observed));
					expect(writersIntent, "control: the writer's intent was written").toEqual([name, String(writer.pid)]);
					const quoted = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
					// The notice names the side that cannot be read: here the registration's, never the dead writer's.
					const cannotTell = (reading: string) =>
						new RegExp(
							`^cannot tell which checkout the worktree registration \\S*/worktrees/${name} belongs to: ${reading} \\(.*\\), and the omp process that died was writing ${quoted(ownCheckout)}; it is left as it is`,
						);
					const unknown = expect.arrayContaining([
						expect.stringMatching(
							state === "the record of what is being written cannot be read"
								? /^cannot read \S*omp-worktree-registrations\.intent, which names the worktree registrations omp processes are writing: /
								: state === "its gitdir cannot be read"
									? cannotTell("its gitdir cannot be read")
									: cannotTell(`the checkout it records, ${quoted(alias)}, cannot be read`),
						),
					]);
					if (state === "control: its gitdir names another checkout") {
						// Nothing of this intent's: the registration stays, and the intent that named it goes.
						expect({ afterBlocked, keptOriginal, originalLeft: observed.originalLeft }).toEqual({
							afterBlocked: [""],
							keptOriginal: true,
							originalLeft: true,
						});
					} else if (state === "control: its gitdir names this checkout through a symlink") {
						expect({ keptOriginal, blocked: observed.blocked, next: observed.next }).toEqual({
							keptOriginal: false,
							blocked: "ok",
							next: "ok",
						});
					} else if (state === "its gitdir cannot be read") {
						// Read again, the record names another checkout: the registration was never this holder's to remove.
						expect({
							afterBlocked,
							keptOriginal,
							blockedNotices: observed.blockedNotices,
							originalLeft: observed.originalLeft,
						}).toEqual({
							afterBlocked: [name, String(writer.pid)],
							keptOriginal: true,
							blockedNotices: unknown,
							originalLeft: true,
						});
					} else if (state === "the checkout it belongs to is gone") {
						expect({
							stranded: keptOriginal && afterBlocked[0] !== name,
							originalLeft: observed.originalLeft,
							next: observed.next,
						}).toEqual({
							stranded: false,
							originalLeft: false,
							next: "ok",
						});
					} else {
						expect({
							afterBlocked,
							keptOriginal,
							blockedNotices: observed.blockedNotices,
							originalLeft: observed.originalLeft,
							next: observed.next,
						}).toEqual({
							afterBlocked: [name, String(writer.pid)],
							keptOriginal: true,
							blockedNotices: unknown,
							originalLeft: false,
							next: "ok",
						});
					}
				} finally {
					if (blockedPath && existsSync(blockedPath)) await fs.chmod(blockedPath, blockedMode || 0o755);
					await fs.writeFile(path.join(probe.state, "release"), "");
					const deadline = Date.now() + 5_000;
					while (pidOfGit > 0 && processAlive(pidOfGit) && Date.now() < deadline) await Bun.sleep(20);
				}
			}, 60_000);
		}
	},
);

/**
 * `git worktree add` writes a registration's `gitdir` from the real path of the checkout (`strbuf_realpath`), while a
 * start names the checkout as its caller spelled it, and Git 2.48 and later write that path from the registration
 * under `worktree.useRelativePaths`, which also sets `extensions.relativeWorktrees` in the repository's config.
 * PAUSE_GIT writes the path as given, so no row above reads the two spellings of one checkout a symlink in the path
 * leaves. These stand-ins write `gitdir` as each of those gits writes it.
 */
const PAUSE_GIT_REAL = PAUSE_GIT.replace(
	'echo "$checkout/.git" > "$reg/gitdir"',
	'echo "$(cd "$checkout" && pwd -P)/.git" > "$reg/gitdir"',
);
const PAUSE_GIT_RELATIVE = PAUSE_GIT.replace(
	'echo "$checkout/.git" > "$reg/gitdir"',
	'echo "$(realpath --relative-to="$reg" "$(cd "$checkout" && pwd -P)")/.git" > "$reg/gitdir"',
);

describe.skipIf(process.platform !== "linux")("a dead omp writer's registration git spelled its own way", () => {
	for (const state of [
		"control: the path holds no symlink and the checkout is there",
		"control: the path holds no symlink and the checkout is gone",
		"control: the path goes through a symlink and the checkout is there",
		"the path goes through a symlink and the checkout is gone",
		"the gitdir is written from the registration and the checkout is gone",
	] as const) {
		it(`is removed where ${state}`, async () => {
			const relative = state.startsWith("the gitdir is written from the registration");
			const standIn = relative ? PAUSE_GIT_RELATIVE : PAUSE_GIT_REAL;
			expect(standIn, "control: the stand-in writes gitdir as git writes it").not.toBe(PAUSE_GIT);
			const probe = await makeRepo(standIn);
			// As the git that writes a relative path sets it. The repository format stays 0: the git of the test image
			// (2.47) refuses a repository of format 1 with an extension it does not know, and reads this one.
			if (relative) git(probe, "config", "extensions.relativeWorktrees", "true");
			if (state.includes("through a symlink")) {
				await fs.mkdir(path.join(root, "iso-real"));
				await fs.symlink(path.join(root, "iso-real"), path.join(root, "iso"), "dir");
			}
			const writer = spawnProbe(probe, "start", "a", {
				PROBE_PARTIAL: "1",
				PROBE_REPO: probe.repo,
				PROBE_HEAD: git(probe, "rev-parse", "HEAD"),
			});
			let pidOfGit = 0;
			try {
				await waitUntil("half-written registration", () => existsSync(path.join(probe.state, "entered")), writer);
				pidOfGit = Number(await fs.readFile(path.join(probe.state, "git-pid"), "utf8"));
				const name = (await fs.readFile(path.join(probe.state, "partial-name"), "utf8")).trim();
				const admin = path.join(probe.repo, ".git", "worktrees", name);
				const intentFile = path.join(probe.repo, ".git", "omp-worktree-registrations.intent");
				const intended = ((await readIfExists(intentFile)) ?? "").split("\n")[3] ?? "";
				const recorded = (await fs.readFile(path.join(admin, "gitdir"), "utf8")).trim();
				// The checkout as the start named it, and as git records it, while both are still there to read.
				const given = path.join(root, "iso", "a", "m");
				const real = await fs.realpath(given);
				const spelled = {
					absolute: path.isAbsolute(recorded),
					leadsToTheCheckout: path.resolve(admin, path.dirname(recorded)) === real,
					asGiven: recorded === path.join(given, ".git"),
				};
				writer.process.kill("SIGKILL");
				await writer.process.exited;
				await waitUntil("git writer exit", () => !processAlive(pidOfGit));
				// A later add can reuse the name, so this file, not the name, says the original registration is there.
				const original = path.join(admin, "original-registration");
				await fs.writeFile(original, String(writer.pid));
				const originalThere = async () => (await readIfExists(original)) === String(writer.pid);
				if (state.endsWith("the checkout is gone")) {
					await fs.rm(real, { recursive: true });
					await expect(fs.stat(real), "control: the checkout is gone").rejects.toMatchObject({ code: "ENOENT" });
				}
				const blocked = await spawnProbe(probe, "start", "b").done;
				const keptOriginal = await originalThere();
				const afterBlocked = ((await readIfExists(intentFile)) ?? "").split("\n").slice(0, 2);
				const next = await spawnProbe(probe, "start", "c").done;
				const observed = {
					recorded,
					intended,
					spelled,
					afterBlocked,
					keptOriginal,
					blocked: resultOf(blocked),
					blockedNotices: noticesOf(blocked).map(notice => notice.notice),
					next: resultOf(next),
					originalLeft: await originalThere(),
				};
				console.log("READER-REALPATH", state, JSON.stringify(observed));
				expect(spelled, "control: how the stand-in spelled the checkout").toEqual({
					absolute: !relative,
					leadsToTheCheckout: true,
					asGiven: !relative && !state.includes("through a symlink"),
				});
				expect({
					intendedAsGitRecordsIt: intended === real,
					keptOriginal,
					originalLeft: observed.originalLeft,
					blocked: observed.blocked,
					next: observed.next,
				}).toEqual({
					intendedAsGitRecordsIt: true,
					keptOriginal: false,
					originalLeft: false,
					blocked: "ok",
					next: "ok",
				});
			} finally {
				await fs.writeFile(path.join(probe.state, "release"), "");
				const deadline = Date.now() + 5_000;
				while (pidOfGit > 0 && processAlive(pidOfGit) && Date.now() < deadline) await Bun.sleep(20);
			}
		}, 60_000);
	}
});

/**
 * `text` as the natives quote it in a notice: in double quotes, with a quote, a backslash, and each control character
 * and white space other than a space escaped as Rust's `char::escape_default` escapes them.
 */
function shownInNotice(text: string): string {
	let shown = "";
	for (const c of text) {
		if (c === '"' || c === "\\") shown += `\\${c}`;
		else if (c === "\t") shown += "\\t";
		else if (c === "\r") shown += "\\r";
		else if (c === "\n") shown += "\\n";
		else if (c !== " " && /[\p{Cc}\p{White_Space}]/u.test(c)) shown += `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`;
		else shown += c;
	}
	return `"${shown}"`;
}

/** The row whose `gitdir` is a symlink that leads nowhere, in place of the file git writes. */
const DANGLING_GITDIR = "its gitdir is a symlink that leads nowhere";

/**
 * The text each row writes in the dead writer's `gitdir`, given the writer's checkout, the registration and a foreign
 * checkout whose `.git` names it; `null` for the rows of an older intent, which write their own.
 */
const GITDIR_TEXTS: Record<string, ((own: string, admin: string, foreign: string) => string) | null> = {
	"control: its gitdir names another checkout whose .git names the registration": (_own, _admin, foreign) =>
		`${path.join(foreign, ".git")}\n`,
	"control: its gitdir names its own checkout with a trailing slash": own => `${path.join(own, ".git")}/\n`,
	'its gitdir holds "/"': () => "/\n",
	'its gitdir holds "//"': () => "//\n",
	'its gitdir holds "/.git"': () => "/.git\n",
	"its gitdir does not end in .git": own => `${path.join(own, "not-dot-git")}\n`,
	"its gitdir holds a newline alone": () => "\n",
	"its gitdir holds white space alone": () => " \t\n",
	"its gitdir holds its checkout after a space": own => ` ${path.join(own, ".git")}\n`,
	"its gitdir holds its checkout before a space": own => `${path.join(own, ".git")} \n`,
	"its gitdir holds its checkout before a tab": own => `${path.join(own, ".git")}\t\n`,
	"its gitdir holds its checkout before a carriage return": own => `${path.join(own, ".git")}\r\n`,
	"its gitdir holds its checkout with a NUL in it": own => `${path.join(own, ".git")}\0\n`,
	"its gitdir holds its checkout after a control character": own => `\x1b${path.join(own, ".git")}\n`,
	"its gitdir holds its checkout through a .. part": own => `${own}/sub/../.git\n`,
	"its gitdir holds its checkout through a . part": own => `${own}/./.git\n`,
	"its gitdir holds its checkout's .git and a . part after it": own => `${path.join(own, ".git")}/.\n`,
	"its gitdir holds its checkout with no newline": own => path.join(own, ".git"),
	[DANGLING_GITDIR]: () => "",
	"its gitdir holds its checkout relative to the registration": (own, admin) =>
		`${path.relative(admin, path.join(own, ".git"))}\n`,
	"control: an older intent names the checkout through a symlink that is there": null,
	"an older intent names the checkout through a symlink that is gone": null,
};

/**
 * A registration is removed only on a reading that proves it the dead writer's. Git writes the absolute path of
 * `<checkout>/.git` and a newline in a registration's `gitdir` (a relative one only where the repository sets
 * `extensions.relativeWorktrees`), in a regular file, so any other text proves nothing: white space at either end, a
 * control character, a `.` or `..` part, no newline at its end, a relative path, a path with no parent or one whose
 * last part is not `.git`; nor does a `gitdir` that is a symlink, which an open follows to wherever it leads, or,
 * where it leads nowhere, reads as nothing written yet. A foreign checkout whose `.git` names the registration stands
 * for whoever it may belong to. An intent written before omp recorded a checkout as git does names it as the start
 * was given it, through a symlink: once that symlink is gone, nothing proves the two spellings one. Each registration
 * left so is told in the start's notices and, as the start of a task fails on it, in the error the task's result
 * shows, with the command that removes it; the start fails as git dies on the registration it left, except where git
 * itself skips it (a `gitdir` it cannot read). The probe child makes `<iso>/a` and `<iso>/b` itself, so those rows
 * move the writer's checkout to `<iso>/x`, which no later start makes, as a start makes only its own.
 */
describe.skipIf(process.platform !== "linux")("a dead omp writer's registration a start cannot prove its own", () => {
	for (const state of Object.keys(GITDIR_TEXTS)) {
		it(`is left with its intent, and the start says so, unless ${state}`, async () => {
			const older = state.includes("an older intent");
			const probe = await makeRepo(older ? PAUSE_GIT_REAL : PAUSE_GIT);
			const iso = path.join(root, "iso");
			const isoReal = path.join(root, "iso-real");
			if (older) {
				await fs.mkdir(isoReal);
				await fs.symlink(isoReal, iso, "dir");
			}
			const writer = spawnProbe(probe, "start", "a", {
				PROBE_PARTIAL: "1",
				PROBE_REPO: probe.repo,
				PROBE_HEAD: git(probe, "rev-parse", "HEAD"),
			});
			let pidOfGit = 0;
			try {
				await waitUntil("half-written registration", () => existsSync(path.join(probe.state, "entered")), writer);
				pidOfGit = Number(await fs.readFile(path.join(probe.state, "git-pid"), "utf8"));
				const name = (await fs.readFile(path.join(probe.state, "partial-name"), "utf8")).trim();
				const admin = path.join(probe.repo, ".git", "worktrees", name);
				const gitdir = path.join(admin, "gitdir");
				const intentFile = path.join(probe.repo, ".git", "omp-worktree-registrations.intent");
				const ownCheckout = path.dirname((await fs.readFile(gitdir, "utf8")).trim());
				writer.process.kill("SIGKILL");
				await writer.process.exited;
				await waitUntil("git writer exit", () => !processAlive(pidOfGit));
				// A later add can reuse the name, so this file, not the name, says the original registration is there.
				const original = path.join(admin, "original-registration");
				await fs.writeFile(original, String(writer.pid));
				const originalThere = async () => (await readIfExists(original)) === String(writer.pid);
				let written = "";
				let legacy = "";
				let recorded = "";
				if (older) {
					// The registration as git writes it (the real path), and the intent as omp wrote it before it
					// recorded a checkout so (the path it was given).
					recorded = path.join(isoReal, "x", "m");
					legacy = path.join(iso, "x", "m");
					await fs.mkdir(recorded, { recursive: true });
					expect(await fs.realpath(legacy), "control: the two spellings are one checkout").toBe(recorded);
					await fs.writeFile(gitdir, `${path.join(recorded, ".git")}\n`);
					const lines = (await fs.readFile(intentFile, "utf8")).split("\n");
					lines[3] = legacy;
					await fs.writeFile(intentFile, lines.join("\n"));
					await fs.rm(recorded, { recursive: true });
					if (state.endsWith("is gone")) await fs.rm(iso);
					await expect(fs.stat(legacy), "control: the checkout is gone").rejects.toMatchObject({ code: "ENOENT" });
				} else {
					const foreign = path.join(root, "foreign");
					await fs.mkdir(foreign);
					await fs.writeFile(path.join(foreign, ".git"), `gitdir: ${admin}\n`);
					await fs.mkdir(path.join(ownCheckout, "sub"));
					expect(await fs.realpath(foreign), "control: the foreign checkout is another").not.toBe(
						await fs.realpath(ownCheckout),
					);
					written = GITDIR_TEXTS[state]?.(ownCheckout, admin, foreign) ?? "";
					await fs.writeFile(gitdir, written);
					if (state === DANGLING_GITDIR) {
						await fs.rm(gitdir);
						await fs.symlink(path.join(root, "nowhere", ".git"), gitdir);
						await expect(fs.stat(gitdir), "control: the symlink leads nowhere").rejects.toMatchObject({
							code: "ENOENT",
						});
					}
				}
				const intentBefore = await fs.readFile(intentFile, "utf8");
				const writersRecord = intentBefore.split("\n").slice(0, 4);
				const blocked = await spawnProbe(probe, "start", "b").done;
				const afterBlocked = ((await readIfExists(intentFile)) ?? "").split("\n").slice(0, 4);
				// A task's start, as the task tool starts one: what its result shows.
				const ensured = String(resultOf(await spawnProbe(probe, "ensure", "e").done));
				const observed = {
					written,
					writersRecord,
					afterBlocked,
					blocked: resultOf(blocked),
					blockedNotices: noticesOf(blocked).map(notice => notice.notice),
					ensured,
					originalLeft: await originalThere(),
				};
				console.log("READER-PROVE", state, JSON.stringify(observed));
				expect(writersRecord.slice(0, 2), "control: the writer's intent was written").toEqual([
					name,
					String(writer.pid),
				]);
				const quoted = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
				const cannotTell = new RegExp(
					`^cannot tell which checkout the worktree registration \\S*/worktrees/${name} belongs to: ${
						older
							? `it records the checkout ${quoted(recorded)}, and the omp process that died was writing ${quoted(legacy)}; ${quoted(path.join(iso, "x"))}, on the way to the second, is gone`
							: state === DANGLING_GITDIR
								? `its gitdir is a symlink to ${quoted(shownInNotice(path.join(root, "nowhere", ".git")))}, where git writes a file`
								: `its gitdir holds ${quoted(shownInNotice(written))}, which names no checkout: `
					}`,
				);
				if (state === "control: its gitdir names another checkout whose .git names the registration") {
					// Nothing of this intent's: the registration stays, and the intent that named only its name goes.
					expect({
						originalLeft: observed.originalLeft,
						writerKept: afterBlocked[1] === String(writer.pid),
					}).toEqual({
						originalLeft: true,
						writerKept: false,
					});
				} else if (
					state === "control: an older intent names the checkout through a symlink that is there" ||
					state === "control: its gitdir names its own checkout with a trailing slash"
				) {
					expect({ originalLeft: observed.originalLeft, blocked: observed.blocked }).toEqual({
						originalLeft: false,
						blocked: "ok",
					});
				} else if (state === DANGLING_GITDIR) {
					// Git skips a registration whose gitdir it cannot read, so the starts after it may go on.
					const removal = `\`rm -rf -- '${admin}'\``;
					expect({
						originalLeft: observed.originalLeft,
						afterBlocked,
						blamesNoIntent: observed.blockedNotices.some(notice =>
							notice.includes("no intent of an omp process that died names it"),
						),
						told: observed.blockedNotices.some(notice => cannotTell.test(notice) && notice.includes(removal)),
					}).toEqual({
						originalLeft: true,
						afterBlocked: writersRecord,
						blamesNoIntent: false,
						told: true,
					});
				} else {
					const removal = `\`rm -rf -- '${admin}'\``;
					expect({
						originalLeft: observed.originalLeft,
						afterBlocked,
						blockedNotices: observed.blockedNotices,
						blamesNoIntent: observed.blockedNotices.some(notice =>
							notice.includes("no intent of an omp process that died names it"),
						),
						told: observed.blockedNotices.some(notice => cannotTell.test(notice) && notice.includes(removal)),
						blockedOk: observed.blocked === "ok",
						ensuredFailed: ensured.startsWith("failed: "),
						ensuredTells: ensured.split("\n").some(line => cannotTell.test(line) && line.includes(removal)),
					}).toEqual({
						originalLeft: true,
						afterBlocked: writersRecord,
						blockedNotices: expect.arrayContaining([expect.stringMatching(cannotTell)]),
						blamesNoIntent: false,
						told: true,
						blockedOk: false,
						ensuredFailed: true,
						ensuredTells: true,
					});
				}
			} finally {
				await fs.writeFile(path.join(probe.state, "release"), "");
				const deadline = Date.now() + 5_000;
				while (pidOfGit > 0 && processAlive(pidOfGit) && Date.now() < deadline) await Bun.sleep(20);
			}
		}, 60_000);
	}
});

/**
 * The repository sets `extensions.relativeWorktrees`, and the dead writer's registration holds a relative `gitdir` that
 * goes through a symlink and then `..`. Git reads a relative `gitdir` through the file system
 * (`strbuf_realpath_forgiving` of `<registration>/<text>`), which leads it to a foreign checkout whose `.git` names the
 * registration; a reading of the text alone leads to the writer's own checkout. Git writes all of a relative path's
 * `..` parts first, so a `..` after a name proves nothing: the registration and the intent stay, the start says why,
 * and, as git dies on the registration left, the start does not go on. Controls in the same row: the writer's intent
 * was written; the file system leads the text to the foreign checkout; and, in the control row, the relative text git
 * writes for the writer's own checkout removes the registration.
 */
describe.skipIf(process.platform !== "linux")("a dead omp writer's relative gitdir that climbs after a name", () => {
	for (const state of [
		"control: the relative text git writes for its own checkout",
		"its relative gitdir leads through a symlink then .. to a foreign checkout",
	] as const) {
		it(`is left with its intent, and the start says so, unless ${state}`, async () => {
			const probe = await makeRepo(PAUSE_GIT);
			git(probe, "config", "extensions.relativeWorktrees", "true");
			const writer = spawnProbe(probe, "start", "a", {
				PROBE_PARTIAL: "1",
				PROBE_REPO: probe.repo,
				PROBE_HEAD: git(probe, "rev-parse", "HEAD"),
			});
			let pidOfGit = 0;
			try {
				await waitUntil("half-written registration", () => existsSync(path.join(probe.state, "entered")), writer);
				pidOfGit = Number(await fs.readFile(path.join(probe.state, "git-pid"), "utf8"));
				const name = (await fs.readFile(path.join(probe.state, "partial-name"), "utf8")).trim();
				const admin = path.join(probe.repo, ".git", "worktrees", name);
				const gitdir = path.join(admin, "gitdir");
				const intentFile = path.join(probe.repo, ".git", "omp-worktree-registrations.intent");
				const ownCheckout = path.dirname((await fs.readFile(gitdir, "utf8")).trim());
				writer.process.kill("SIGKILL");
				await writer.process.exited;
				await waitUntil("git writer exit", () => !processAlive(pidOfGit));
				const original = path.join(admin, "original-registration");
				await fs.writeFile(original, String(writer.pid));
				await fs.mkdir(ownCheckout, { recursive: true });
				const realAdmin = await fs.realpath(admin);
				const realOwn = await fs.realpath(ownCheckout);
				const fromRoot = path.relative(root, realOwn);
				const up = path.relative(realAdmin, root);
				const far = path.join(root, "far");
				await fs.mkdir(path.join(far, "sub"), { recursive: true });
				await fs.symlink(path.join(far, "sub"), path.join(root, "link"), "dir");
				const foreign = path.join(far, fromRoot);
				await fs.mkdir(foreign, { recursive: true });
				await fs.writeFile(path.join(foreign, ".git"), `gitdir: ${admin}\n`);
				const viaLink = `${up}/link/../${fromRoot}`;
				const written = state.startsWith("control")
					? `${path.relative(realAdmin, path.join(realOwn, ".git"))}\n`
					: `${viaLink}/.git\n`;
				await fs.writeFile(gitdir, written);
				// Not path.join, which drops `link/..` as text: realpath(3) of the joined string reads it as git does.
				const fsReads = await fs.realpath(`${realAdmin}/${viaLink}`);
				const intentBefore = await fs.readFile(intentFile, "utf8");
				const writersRecord = intentBefore.split("\n").slice(0, 4);
				const blocked = await spawnProbe(probe, "start", "b").done;
				const afterBlocked = ((await readIfExists(intentFile)) ?? "").split("\n").slice(0, 4);
				const observed = {
					written,
					fsReads,
					foreign: await fs.realpath(foreign),
					own: realOwn,
					blocked: resultOf(blocked),
					blockedNotices: noticesOf(blocked).map(notice => notice.notice),
					originalLeft: (await readIfExists(original)) === String(writer.pid),
				};
				console.log("READER-PROVE", state, JSON.stringify(observed));
				expect(writersRecord.slice(0, 2), "control: the writer's intent was written").toEqual([
					name,
					String(writer.pid),
				]);
				expect(fsReads, "control: the file system leads the symlink text to the foreign checkout").toBe(
					observed.foreign,
				);
				expect(observed.foreign, "control: the foreign checkout is another").not.toBe(realOwn);
				if (state.startsWith("control")) {
					expect({ originalLeft: observed.originalLeft, blocked: observed.blocked }).toEqual({
						originalLeft: false,
						blocked: "ok",
					});
				} else {
					const told = `/worktrees/${name} belongs to: its gitdir holds ${shownInNotice(written)}, which names no checkout: it holds a \`..\` part after a name`;
					expect({
						originalLeft: observed.originalLeft,
						afterBlocked,
						blockedOk: observed.blocked === "ok",
						told: observed.blockedNotices.some(
							notice =>
								notice.startsWith("cannot tell which checkout the worktree registration ") &&
								notice.includes(told),
						),
					}).toEqual({
						originalLeft: true,
						afterBlocked: writersRecord,
						blockedOk: false,
						told: true,
					});
				}
			} finally {
				await fs.writeFile(path.join(probe.state, "release"), "");
				// The paused git is another process, whose exit no promise of this test resolves on.
				const deadline = Date.now() + 5_000;
				while (pidOfGit > 0 && processAlive(pidOfGit) && Date.now() < deadline) await Bun.sleep(20);
			}
		}, 60_000);
	}
});

/**
 * A start whose backend failed, and a step after it that failed too. The start's error comes first, then each notice
 * that asks a person to act, then the later failure: a failure after the start never takes the place of its error or
 * its notices. The natives are stand-ins (`vi.spyOn`): the first backend to start tells an actionable notice and fails,
 * and each row makes its fault where the step reads the file system. Each row has its control in the same run: the
 * same start without the fault.
 */
describe("an isolated start that fails, and a step after it that fails too", () => {
	const notice = "cannot read the DF record of the registrations; the next start of the repository reads it again";
	const primary = "DF start failed";
	const unavailable = "DF backend UNAVAILABLE";
	const second = "DF second start failed";
	const { Btrfs, Rcopy } = natives.IsoBackendKind;

	interface Failed {
		/** What the start rejected with. */
		message: string;
		/** How many backends started. */
		starts: number;
		/** Whether the fault of the row was made. */
		faulted: boolean;
		/** The run's dir. */
		slot: string;
	}

	/** The run a fault is made in: its dir, and how many backends have started so far. */
	interface Run {
		slot: string;
		starts: () => number;
	}

	/**
	 * Starts agent `label` of a fresh repository named `label` with `candidates` for backends. The first backend to
	 * start tells `notice`, then fails: as unavailable where another backend follows it, else with `primary`; a second
	 * fails with `second`. `stop` stands in for the stop of each backend. `fault` makes the fault of the row in the
	 * run, and returns whether it was made, read once the start is over.
	 */
	async function failedStart(
		label: string,
		candidates: [natives.IsoBackendKind, ...natives.IsoBackendKind[]],
		stop: (slot: string) => Promise<void>,
		fault: (run: Run) => () => boolean,
	): Promise<Failed> {
		const repo = path.join(root, label);
		await fs.mkdir(repo);
		for (const args of [
			["init", "-q"],
			["-c", "user.name=DF", "-c", "user.email=df@example.test", "commit", "--allow-empty", "-qm", "fixture"],
		]) {
			const git = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
			expect(git.exitCode, git.stderr.toString()).toBe(0);
		}
		setWorktreesDir(path.join(root, "slots"));
		try {
			const slot = taskIsolationBaseDir(repo, label);
			vi.spyOn(natives, "isoResolve").mockResolvedValue({ kind: candidates[0], candidates, fellBack: false });
			vi.spyOn(natives, "isoIsUnavailableError").mockImplementation(message => message.includes("UNAVAILABLE"));
			let starts = 0;
			const faulted = fault({ slot, starts: () => starts });
			vi.spyOn(natives, "isoStart").mockImplementation(async (_kind, _repo, _dir, _signal, notify) => {
				starts += 1;
				if (starts > 1) throw new Error(second);
				notify?.(null, notice);
				throw new Error(candidates.length > 1 ? unavailable : primary);
			});
			vi.spyOn(natives, "isoStop").mockImplementation(() => stop(slot));
			const message = await ensureIsolation(repo, label).then(
				() => "unexpected success",
				error => (error instanceof Error ? error.message : String(error)),
			);
			return { message, starts, faulted: faulted(), slot };
		} finally {
			vi.restoreAllMocks();
			setWorktreesDir(undefined);
		}
	}

	const stops = () => Promise.resolve();
	const noFault = () => () => false;

	/** The `nth` removal of the run's dir (`fs.rm`) after the first start fails with EACCES; whether it did. */
	const denyRemoval =
		(nth: number) =>
		({ slot, starts }: Run) => {
			const rm = fs.rm;
			let calls = 0;
			vi.spyOn(fs, "rm").mockImplementation((async (
				target: Parameters<typeof fs.rm>[0],
				options?: Parameters<typeof fs.rm>[1],
			) => {
				if (target === slot && starts() === 1 && ++calls === nth)
					throw Object.assign(new Error("DF rm EACCES"), { code: "EACCES" });
				await rm(target, options);
			}) as typeof fs.rm);
			return () => calls >= nth;
		};

	/**
	 * At the making of the run's dir (`fs.mkdir`) for the next backend, once the first has started: where `deny`, it
	 * fails with EACCES; else a directory takes the name of the owner's record in it, so the record cannot be written.
	 * Whether it was reached.
	 */
	const atNextMaking =
		(deny: boolean) =>
		({ slot, starts }: Run) => {
			const mkdir = fs.mkdir;
			let reached = false;
			vi.spyOn(fs, "mkdir").mockImplementation((async (
				target: Parameters<typeof fs.mkdir>[0],
				options?: Parameters<typeof fs.mkdir>[1],
			) => {
				const at = target === slot && starts() === 1 && !reached;
				reached ||= at;
				if (at && deny) throw Object.assign(new Error("DF mkdir EACCES"), { code: "EACCES" });
				const made = await mkdir(target, options);
				if (at) await mkdir(path.join(slot, ownership.ISOLATION_OWNER_FILE));
				return made;
			}) as typeof fs.mkdir);
			return () => reached;
		};

	/** Whether `message` holds each of `parts`, in that order. */
	function inOrder(message: string, parts: string[]): boolean {
		let at = 0;
		for (const part of parts) {
			const found = message.indexOf(part, at);
			if (found < 0) return false;
			at = found + part.length;
		}
		return true;
	}

	it("keeps the start's error and its notice when the record of a retained backend cannot be written", async () => {
		// The backend cannot be stopped, so its dir stays with a record of it for `omp worktree clear`; a directory
		// that has the record's name makes that write fail (EISDIR).
		const blocked = await failedStart(
			"df-retained",
			[Btrfs],
			async slot => {
				await fs.mkdir(path.join(slot, ownership.RETAINED_BACKEND_FILE));
				throw new Error("DF stop EBUSY");
			},
			({ slot }) =>
				() =>
					existsSync(path.join(slot, ownership.RETAINED_BACKEND_FILE)),
		);
		const control = await failedStart(
			"df-retained-control",
			[Btrfs],
			async () => {
				throw new Error("DF stop EBUSY");
			},
			noFault,
		);
		console.log("DF-RETAINED", JSON.stringify({ blocked, control }));
		expect(blocked.faulted).toBe(true);
		expect(
			inOrder(blocked.message, [
				primary,
				notice,
				"then stopping the backend of ",
				"DF stop EBUSY",
				"then recording the retained backend in ",
				" failed too: ",
			]),
			blocked.message,
		).toBe(true);
		expect(inOrder(control.message, [primary, notice, "DF stop EBUSY"]), control.message).toBe(true);
		expect(control.message).not.toContain("recording the retained backend");
		expect((await fs.stat(path.join(control.slot, ownership.RETAINED_BACKEND_FILE))).isFile()).toBe(true);
	}, 60_000);

	it("keeps the start's error and its notice when the run's dir cannot be removed", async () => {
		const blocked = await failedStart("df-removal", [Rcopy], stops, denyRemoval(1));
		const control = await failedStart("df-removal-control", [Rcopy], stops, noFault);
		console.log("DF-REMOVAL", JSON.stringify({ blocked, control }));
		expect(blocked.faulted).toBe(true);
		expect(
			inOrder(blocked.message, [primary, notice, `then removing ${blocked.slot} failed too: DF rm EACCES`]),
			blocked.message,
		).toBe(true);
		expect(inOrder(control.message, [primary, notice]), control.message).toBe(true);
		expect(control.message).not.toContain("failed too");
		expect(existsSync(control.slot)).toBe(false);
	}, 60_000);

	it("keeps the start's error and its notice when the backend cannot be stopped", async () => {
		const blocked = await failedStart(
			"df-stop",
			[Rcopy],
			async () => {
				throw new Error("DF stop failed");
			},
			noFault,
		);
		const control = await failedStart("df-stop-control", [Rcopy], stops, noFault);
		console.log("DF-STOP", JSON.stringify({ blocked, control }));
		expect(
			inOrder(blocked.message, [primary, notice, "then stopping the backend of ", "failed too: DF stop failed"]),
			blocked.message,
		).toBe(true);
		expect(inOrder(control.message, [primary, notice]), control.message).toBe(true);
		expect(control.message).not.toContain("stopping");
	}, 60_000);

	for (const [step, fault, told] of [
		// The removal that clears the dir for the next backend: the one after the removal that follows the first
		// backend's failure.
		["its dir cannot be removed", denyRemoval(2), "then removing "],
		["its dir cannot be made", atNextMaking(true), "then making "],
		["its owner cannot be recorded", atNextMaking(false), "then recording the owner of "],
	] as const) {
		it(`keeps the first backend's error and its notice when the next backend is set up and ${step}`, async () => {
			// The first backend is unavailable; the start goes on to the next, whose set-up fails.
			const label = `df-next-${step.split(" ").at(-1)}`;
			const blocked = await failedStart(label, [Btrfs, Rcopy], stops, fault);
			const control = await failedStart(`${label}-control`, [Btrfs, Rcopy], stops, noFault);
			console.log("DF-NEXT", step, JSON.stringify({ blocked, control }));
			expect(blocked.faulted).toBe(true);
			expect(blocked.starts).toBe(1);
			expect(
				inOrder(blocked.message, [unavailable, notice, told, " for the next backend failed too: "]),
				blocked.message,
			).toBe(true);
			expect(control.starts).toBe(2);
			expect(inOrder(control.message, [second, notice]), control.message).toBe(true);
		}, 60_000);
	}
});
