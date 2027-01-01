/**
 * Isolated subagents of one repository that start together each register a linked worktree in it (the rcopy backend's
 * `git worktree add`) and soon delete that registration again (`detachGitDir`). Git takes no lock there: an add reads
 * every registration and dies on one that another add is still writing, or that a detach is deleting
 * (`fatal: failed to read .git/worktrees/m/commondir: Success`), and the subagent whose add died never started. Git's
 * add also exits 0 when a `git worktree prune` took its registration while it ran.
 *
 * The `git` first on the probe process's PATH stands in for those races. Its `worktree add` (numbered `add-<n>` in
 * `$PROBE_STATE`, in the order the adds begin):
 * - fails as git does when it begins while another add runs (`overlap`), and takes no number;
 * - waits, before it adds, until a file named in `hold-before-<n>` exists, and after it, for `hold-after-<n>`;
 * - with `watch-<n>`, fails as git does when a registration that stood as it began is deleted before it ends
 *   (`overlap`), unless a file named there appears first;
 * - with `fault-<n>`, fails with a registration race (`race`, `enoent`, `enoent-bare` with an unquoted absolute
 *   path, `race-id` for a registration whose id is `worktrees`) or another error (`other`, `stray`), or exits 0 with
 *   its registration deleted (`lose`) or with no `.git` in its tree (`nogit`).
 * Each wait ends on an event (the probe or `git` writes the file), never on a clock: a start that waits for the lock
 * writes `contended`, so a held add holds exactly until the other start waits for it or runs into it. Each release of
 * the lock writes a `release-*` file holding how many registrations the repository had then.
 *
 * The rows on the native registration lock (bare rcopy starts, `isoStart` and `detachGitDir`) use another stand-in
 * ({@link NATIVE_GIT}): a `worktree add` that starts while another is still running (in any process) fails as git does.
 * A running add first waits for a barrier: every step the scenario names in `$PROBE_STATE/barrier` has been asked for
 * (the probe writes each name just before it starts the step). It then holds until another add has failed, until
 * `released` appears, or for two seconds. So a step that does not wait for the running add runs inside it, and the
 * rows cannot pass by running the steps one after another.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";

const PROBE = path.join(import.meta.dir, "../fixtures/worktree-registration-probe.ts");
const RACE = /failed to read \.git\/worktrees\/[^/]+\/commondir/;

const FAKE_GIT = `#!/bin/sh
if [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "add" ]; then
	# Each add is listed in $PROBE_LIVE while it runs, so a row ends only once every add it began has.
	: > "$PROBE_LIVE/$$"
	trap 'rm -f "$PROBE_LIVE/$$"' EXIT
	state="$PROBE_STATE"
	race="fatal: failed to read .git/worktrees/m/commondir: Success"
	any_of() {
		for name in $(cat "$1"); do
			if [ -e "$state/$name" ]; then return 0; fi
		done
		return 1
	}
	wait_any() {
		[ -f "$1" ] || return 0
		while ! any_of "$1"; do
			[ -d "$state" ] || exit 1
			sleep 0.02
		done
	}
	common=$("$PROBE_REAL_GIT" -C "$2" rev-parse --path-format=absolute --git-common-dir)
	before=$(ls "$common/worktrees" 2>/dev/null)
	if ! mkdir "$state/inflight" 2>/dev/null; then
		: > "$state/overlap"
		echo "$race" >&2
		exit 128
	fi
	n=1
	while ! mkdir "$state/add-$n" 2>/dev/null; do
		[ -d "$state" ] || exit 1
		n=$((n + 1))
	done
	wait_any "$state/hold-before-$n"
	if [ -f "$state/watch-$n" ] && [ -n "$before" ]; then
		# The registrations once more after the watch ended: a start deletes its registration before it ends
		# (settled-<id>).
		while :; do
			[ -d "$state" ] || exit 1
			ended=0
			if any_of "$state/watch-$n"; then ended=1; fi
			for reg in $before; do
				if [ ! -e "$common/worktrees/$reg" ]; then
					: > "$state/overlap"
					rmdir "$state/inflight"
					echo "fatal: failed to read .git/worktrees/$reg/commondir: Success" >&2
					exit 128
				fi
			done
			if [ "$ended" = 1 ]; then break; fi
			sleep 0.02
		done
	fi
	fault=$(cat "$state/fault-$n" 2>/dev/null)
	case "$fault" in
	race) message="$race" ;;
	race-id) message="fatal: failed to read .git/worktrees/worktrees/commondir: Success" ;;
	enoent) message="fatal: could not create directory of '.git/worktrees/m': No such file or directory" ;;
	enoent-bare) message="fatal: $common/worktrees/m/HEAD: No such file or directory" ;;
	other) message="fatal: invalid reference: HEAD" ;;
	stray) message="error: failed to read worktrees/fixtures/HEAD.backup: No such file or directory
error: could not open '$2/cache.git/worktrees/generated.txt': No such file or directory
error: could not open '.git/worktrees/../HEAD': No such file or directory
error: could not open '.git/worktrees/ENOENT/HEAD': Permission denied
error: could not open '/tmp/snapshot .git/worktrees/m/HEAD': No such file or directory
error: could not open '/tmp/snapshot $common/worktrees/m/HEAD': No such file or directory
error: could not open '/tmp/failed to read .git/worktrees/m/HEAD: snapshot': Permission denied
error: could not open '.git/worktrees/m/HEAD: No such file or directory': Permission denied
fatal: failed to read /tmp/snapshot'.git/worktrees/m/commondir: No such file or directory
error: could not open \\"/tmp/snapshot'.git/worktrees/m/HEAD\\": No such file or directory
fatal: could not open '$2/worktrees/generated.txt': No such file or directory" ;;
	esac
	if [ -n "$message" ]; then
		rmdir "$state/inflight"
		echo "$message" >&2
		exit 128
	fi
	# No hook runs, and git reads only the repository's config (makeRepo), so no filter or fsmonitor: an add ends on
	# its own once its state dir is gone.
	"$PROBE_REAL_GIT" -c core.hooksPath=/dev/null "$@"
	code=$?
	if [ "$code" = 0 ] && [ "$fault" = lose ]; then
		for reg in $(ls "$common/worktrees"); do
			case " $(echo $before) " in
			*" $reg "*) ;;
			*) rm -rf "$common/worktrees/$reg" ;;
			esac
		done
	fi
	if [ "$code" = 0 ] && [ "$fault" = nogit ]; then
		# The tree is the argument before the commit: worktree add --detach [--no-checkout] <tree> HEAD.
		tree=""
		last=""
		for arg in "$@"; do tree=$last; last=$arg; done
		rm -f "$tree/.git"
	fi
	rmdir "$state/inflight"
	: > "$state/added-$n"
	wait_any "$state/hold-after-$n"
	exit "$code"
fi
exec "$PROBE_REAL_GIT" "$@"
`;

/** The stand-in `git` of the rows on the native registration lock. */
const NATIVE_GIT = `#!/bin/sh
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

/** A repository with two commits, the stand-in `git`, and the environment that puts it first on the PATH. */
interface ProbeRepo {
	repo: string;
	state: string;
	env: Record<string, string | undefined>;
}

let root: string;
let live: string;
const children: Subprocess[] = [];

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-worktree-registration-"));
	live = await fs.mkdtemp(path.join(os.tmpdir(), "omp-worktree-registration-live-"));
});

afterEach(async () => {
	const ending = children.splice(0);
	for (const child of ending) child.kill();
	await Promise.all(ending.map(child => child.exited));
	// An add of a killed probe ends once its state dir is gone, and leaves $PROBE_LIVE as it ends. Those adds are
	// other processes, with no event in this one: the wait polls their entries, and ends on the condition alone.
	await fs.rm(path.join(root, "state"), { recursive: true, force: true });
	while ((await fs.readdir(live)).length > 0) await Bun.sleep(20);
	await Promise.all([root, live].map(dir => fs.rm(dir, { recursive: true, force: true })));
});

/** A repository in `<root>/<name>`, with the stand-in `git` `standIn`. */
async function makeRepo(name = "repo", standIn = FAKE_GIT): Promise<ProbeRepo> {
	const realGit = Bun.which("git");
	if (!realGit) throw new Error("git is not on PATH");
	const repo = path.join(root, name);
	const bin = path.join(root, "bin");
	const state = path.join(root, "state");
	await Promise.all([fs.mkdir(repo), fs.mkdir(bin), fs.mkdir(state)]);
	// git, here and in the probe, reads only the repository's own config: no global, system or environment config
	// and no template, so no filter, hook or fsmonitor of this host can hold an add.
	const hermetic = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...args: string[]) => {
		const run = Bun.spawnSync([realGit, "-C", repo, ...args], { env: hermetic, stderr: "pipe" });
		expect(run.exitCode, run.stderr.toString()).toBe(0);
	};
	git("init", "-q", "--template=", "-b", "main");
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
	await fs.writeFile(path.join(bin, "git"), standIn, { mode: 0o755 });
	const env = {
		...hermetic,
		PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
		OMP_WORKTREE_DIR: path.join(root, "wt"),
		PROBE_REAL_GIT: realGit,
		PROBE_STATE: state,
		PROBE_LIVE: live,
	};
	return { repo, state, env };
}

function spawnProbe(probe: ProbeRepo, scenario: string, ...extra: string[]) {
	const child = Bun.spawn([process.execPath, PROBE, scenario, probe.repo, probe.state, ...extra], {
		cwd: path.join(import.meta.dir, "../../../.."),
		env: probe.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	children.push(child);
	return { child, lines: readLines(child.stdout) };
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffered = "";
	for await (const chunk of stream) {
		buffered += decoder.decode(chunk, { stream: true });
		for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
			yield buffered.slice(0, end);
			buffered = buffered.slice(end + 1);
		}
	}
	if (buffered) yield buffered;
}

/** Waits for `child` to exit 0 and returns the JSON of the last line it printed. */
async function result(child: Subprocess<"pipe", "pipe", "pipe">, lines: AsyncGenerator<string>): Promise<unknown> {
	const printed: string[] = [];
	for await (const line of lines) printed.push(line);
	const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(printed.at(-1) ?? "null");
}

/** Runs the probe's `scenario` in a child process and returns the JSON line it printed. */
async function runProbe(probe: ProbeRepo, scenario: string): Promise<unknown> {
	const { child, lines } = spawnProbe(probe, scenario);
	child.stdin.end();
	return result(child, lines);
}

/**
 * No add began while another ran, a start waited for the lock while another held it, and each of the two starts let
 * the lock go only once its registration was gone (its detach ran under the lock).
 */
function expectTakingTurns(probe: ProbeRepo): void {
	const releases = readdirSync(probe.state).filter(name => name.startsWith("release-"));
	expect({
		overlap: existsSync(path.join(probe.state, "overlap")),
		contended: existsSync(path.join(probe.state, "contended")),
		registrationsAtRelease: releases.map(name => readFileSync(path.join(probe.state, name), "utf8")),
	}).toEqual({ overlap: false, contended: true, registrationsAtRelease: ["0", "0"] });
}

/** The native stand-in never gave up waiting for its barrier: every step it waited for was asked for. */
function expectBarrierMet(probe: ProbeRepo): void {
	expect(existsSync(path.join(probe.state, "barrier-timeout"))).toBe(false);
}

const writeFaults = (probe: ProbeRepo, ...faults: string[]) =>
	Promise.all(faults.map((fault, index) => fs.writeFile(path.join(probe.state, `fault-${index + 1}`), `${fault}\n`)));

describe.skipIf(process.platform === "win32")("isolated starts of one repository", () => {
	it("control: two bare `git worktree add` runs at once overlap, and one dies as git's add does", async () => {
		const probe = await makeRepo();
		const { results } = (await runProbe(probe, "bare-pair")) as { results: string[] };
		expect(results.filter(entry => entry === "ok")).toHaveLength(1);
		expect(results.find(entry => entry !== "ok")).toMatch(RACE);
		expect(existsSync(path.join(probe.state, "overlap"))).toBe(true);
	}, 60_000);

	it("take turns in one process, so starts that begin together all start", async () => {
		const probe = await makeRepo();
		expect(await runProbe(probe, "together")).toEqual({ results: ["ok", "ok"] });
		expectTakingTurns(probe);
	}, 60_000);

	it("take turns across omp processes, so starts in two processes all start", async () => {
		const probe = await makeRepo();
		await fs.writeFile(path.join(probe.state, "hold-before-1"), "overlap contended settled-a settled-b\n");
		const starts = ["a", "b"].map(id => spawnProbe(probe, "one", id));
		// The barrier: each child prints `ready` once it has loaded the start code, and waits for `go`. A child that
		// ends or prints anything else first fails the row, and `go` is never written: starts that did not begin
		// together prove nothing.
		await Promise.all(
			starts.map(async ({ child, lines }) => {
				const first = await lines.next();
				if (first.done || first.value !== "ready") {
					child.kill();
					throw new Error(
						`a probe child was not ready (${first.value}): ${await new Response(child.stderr).text()}`,
					);
				}
			}),
		);
		for (const { child } of starts) {
			child.stdin.write("go\n");
			child.stdin.end();
		}
		expect(await Promise.all(starts.map(({ child, lines }) => result(child, lines)))).toEqual([
			{ result: "ok" },
			{ result: "ok" },
		]);
		expectTakingTurns(probe);
	}, 60_000);

	it("do not delete a registration while another start's add runs", async () => {
		const probe = await makeRepo();
		expect(await runProbe(probe, "detach")).toEqual({ results: ["ok", "ok"] });
		expectTakingTurns(probe);
	}, 60_000);

	it("control: two leases of one lock file in one process exclude each other, and a released one leaves no file", () => {
		const file = path.join(root, "omp-isolated-start");
		const first = tryAcquireFileLock(file, { removeOnRelease: true });
		expect(first).not.toBeNull();
		expect(tryAcquireFileLock(file, { removeOnRelease: true })).toBeNull();
		first?.release();
		expect(existsSync(`${file}.lock`)).toBe(false);
		const next = tryAcquireFileLock(file, { removeOnRelease: true });
		expect(next).not.toBeNull();
		next?.release();
	});

	it("wait, adding nothing, while another lease in this process holds the repository's start lock", async () => {
		const probe = await makeRepo();
		expect(await runProbe(probe, "held")).toEqual({ seen: "contended", result: "ok", addsWhileHeld: 0 });
	}, 60_000);

	it("stop waiting for the lock on the run's abort signal, having added nothing", async () => {
		const probe = await makeRepo();
		const outcome = (await runProbe(probe, "abort")) as Record<string, unknown>;
		expect(outcome).toMatchObject({ seen: "contended", addsWhileHeld: 0, again: "ok" });
		expect(outcome.result).toMatch(/^failed: .*abort/i);
	}, 60_000);

	for (const fault of ["race", "enoent", "enoent-bare", "race-id"]) {
		it(`start once more when git's add died on a registration race (${fault})`, async () => {
			const probe = await makeRepo();
			await writeFaults(probe, fault);
			expect(await runProbe(probe, "fault")).toEqual({ result: "ok", adds: 2, lockFileLeft: false });
		}, 60_000);
	}

	it("start once more when git's add died on a registration race, in a checkout whose path has spaces", async () => {
		const probe = await makeRepo("a repo with spaces");
		await writeFaults(probe, "enoent-bare");
		expect(await runProbe(probe, "fault")).toEqual({ result: "ok", adds: 2, lockFileLeft: false });
	}, 60_000);

	it("control: another failure of git's add is not retried", async () => {
		const probe = await makeRepo();
		await writeFaults(probe, "other");
		const outcome = (await runProbe(probe, "fault")) as Record<string, unknown>;
		expect(outcome).toMatchObject({ adds: 1, lockFileLeft: false });
		expect(outcome.result).toContain("fatal: invalid reference: HEAD");
	}, 60_000);

	it("do not take a missing path outside the common dir's worktrees/ for a registration race", async () => {
		const probe = await makeRepo();
		await writeFaults(probe, "stray");
		const outcome = (await runProbe(probe, "fault")) as Record<string, unknown>;
		expect(outcome).toMatchObject({ adds: 1, lockFileLeft: false });
		expect(outcome.result).toContain("/repo/worktrees/generated.txt': No such file or directory");
	}, 60_000);

	it("control: a bare `git worktree add` returns with its registration gone when the stand-in loses it", async () => {
		const probe = await makeRepo();
		await writeFaults(probe, "lose");
		expect(await runProbe(probe, "bare")).toEqual({ result: "ok", registered: false });
	}, 60_000);

	it("start once more when git's add returned with its registration gone", async () => {
		const probe = await makeRepo();
		await writeFaults(probe, "lose");
		expect(await runProbe(probe, "fault")).toEqual({ result: "ok", adds: 2, lockFileLeft: false });
	}, 60_000);

	it("fail, naming the registration, when both adds lost it", async () => {
		const probe = await makeRepo();
		await writeFaults(probe, "lose", "lose");
		const outcome = (await runProbe(probe, "fault")) as Record<string, unknown>;
		expect(outcome).toMatchObject({ adds: 2, lockFileLeft: false });
		// M2's native check (crates/iso/src/rcopy.rs, check_registration) finds the loss first, under the lock.
		expect(outcome.result).toMatch(
			/^failed: WorktreeRegistrationLost: .* names \S*worktrees\/m, which is not a git directory/,
		);
	}, 60_000);

	it("start once more when git's add returned without the tree's .git", async () => {
		const probe = await makeRepo();
		await writeFaults(probe, "nogit");
		// The native check removed the registration that still named the tree (crates/iso/src/rcopy.rs,
		// check_registration_or_release); git would refuse to add that path again ("missing but already registered").
		expect(await runProbe(probe, "fault")).toEqual({ result: "ok", adds: 2, lockFileLeft: false });
	}, 60_000);

	it("fail, rather than open a tree with no git, when both adds returned without the tree's .git", async () => {
		const probe = await makeRepo();
		await writeFaults(probe, "nogit", "nogit");
		const outcome = (await runProbe(probe, "fault")) as Record<string, unknown>;
		expect(outcome).toMatchObject({ adds: 2, lockFileLeft: false });
		expect(outcome.result).toMatch(/^failed: WorktreeRegistrationLost: .*, which still named the tree$/);
		const left = await fs.readdir(path.join(probe.repo, ".git", "worktrees")).catch(() => []);
		expect(left).toEqual([]);
	}, 60_000);

	it("accept links that git wrote relative to the real dirs behind a symlinked worktree base", async () => {
		const probe = await makeRepo();
		const real = path.join(root, "real", "deep", "wt");
		await fs.mkdir(real, { recursive: true });
		await fs.symlink(real, path.join(root, "wt-alias"));
		probe.env.OMP_WORKTREE_DIR = path.join(root, "wt-alias");
		// `lexicalMisses`: the tree's link, read against the symlink's path, names no registration; the check that
		// reads it so rejects this start.
		expect(await runProbe(probe, "relative")).toEqual({ result: "ok", lexicalMisses: true });
	}, 60_000);
});

describe.skipIf(process.platform === "win32")("worktree registrations of isolated runs in one repository", () => {
	it("register one at a time, so isolated starts that begin together all start", async () => {
		const probe = await makeRepo("repo", NATIVE_GIT);
		expect(await runProbe(probe, "native-adds")).toEqual({ results: ["ok", "ok"] });
		expectBarrierMet(probe);
	}, 60_000);

	it("are not deleted while another isolated start is registering its own", async () => {
		const probe = await makeRepo("repo", NATIVE_GIT);
		expect(await runProbe(probe, "native-detach")).toEqual({
			first: "ok",
			detach: "ok",
			addDoneAtDetach: true,
			second: "ok",
		});
		expectBarrierMet(probe);
	}, 60_000);

	it("register one at a time across omp processes, so starts in separate processes all start", async () => {
		const probe = await makeRepo("repo", NATIVE_GIT);
		await fs.writeFile(path.join(probe.state, "barrier"), "requested-a requested-b\n");
		const starts = ["a", "b"].map(name => spawnProbe(probe, "native-one", name));
		for (const { child } of starts) child.stdin.end();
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
		expect(await Promise.all(starts.map(({ child, lines }) => result(child, lines)))).toEqual([
			{ result: "ok" },
			{ result: "ok" },
		]);
		expectBarrierMet(probe);
	}, 60_000);
});
