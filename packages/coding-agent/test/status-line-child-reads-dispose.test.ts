/**
 * The reads a status line (and the `/git` overlay) run as child processes end with the line: its `dispose` aborts
 * them, the abort ends each git's whole process tree at once, and `dispose` returns a promise that settles once they
 * are reaped. Each row runs a probe in a child process (fixture `status-line-child-reads-probe.ts`) and checks which
 * processes the read started still run after it was ended.
 *
 * The children are made slow with a hook git runs, or with a `git`/`gh` first on PATH that records its pid and then
 * sleeps in place of the command it matches. Each row checks that the process it watches ran before the read was
 * ended, so a read that never started fails the row instead of passing it.
 *
 * Unix only: the shims are shell scripts, which the native git runner cannot start on Windows. The runner's Windows
 * tree kill has its own rows in `crates/pi-vcs`.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const PROBE = path.join(import.meta.dir, "fixtures", "status-line-child-reads-probe.ts");
const MARKER = "STATUS-LINE-CHILD-READS";
/** How long after the dispose a child may run: a group SIGTERM ends a sleeping child in milliseconds. */
const BOUND_MS = 2_000;

type Tracked = { role: string; pid: number; cmd: string; aliveBefore: boolean };
type Report = {
	started: boolean;
	tracked: Tracked[];
	goneAfterMs?: Record<string, number | null>;
	callResult?: unknown;
};

function realGit(): string {
	const git = Bun.which("git");
	if (!git) throw new Error("UNKNOWN: no git on PATH");
	return git;
}

/** Whether `pid` has not exited: a process that is gone, or a zombie, reads `false`. */
function alive(pid: number): boolean {
	if (fs.existsSync("/proc/self/stat")) {
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat[stat.lastIndexOf(")") + 2] !== "Z";
		} catch {
			return false;
		}
	}
	const out = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
	const state = out.exitCode === 0 ? out.stdout.toString().trim() : "";
	return state !== "" && !state.startsWith("Z");
}

function git(cwd: string, ...args: string[]): void {
	const r = Bun.spawnSync(
		[realGit(), "-c", "user.name=r", "-c", "user.email=r@r", "-c", "protocol.file.allow=always", ...args],
		{ cwd, stdout: "pipe", stderr: "pipe" },
	);
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** A hook or shim that records "$$ $PPID" (or "$$") and then sleeps in place. */
function sleeper(file: string, pidsFile: string, withParent: boolean): void {
	fs.writeFileSync(
		file,
		["#!/bin/sh", `echo ${withParent ? "$$ $PPID" : "$$"} >> ${quote(pidsFile)}`, "exec sleep 60", ""].join("\n"),
		{ mode: 0o755 },
	);
}

/**
 * A `git` that records its pid and sleeps when its arguments, joined by spaces, contain `words`; anything else is
 * real git. `ignoreTerm` makes the sleep ignore SIGTERM, so only a SIGKILL ends it.
 */
function slowGit(bin: string, pidsFile: string, words: string, ignoreTerm = false): void {
	fs.writeFileSync(
		path.join(bin, "git"),
		[
			"#!/bin/sh",
			'case " $* " in',
			`*${quote(` ${words} `)}*) ${ignoreTerm ? "trap '' TERM; " : ""}echo $$ >> ${quote(pidsFile)}; exec sleep 60 ;;`,
			"esac",
			`exec ${quote(realGit())} "$@"`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
}

async function runProbe(repo: string, pidsFile: string, mode: string, segments: string, pathPrefix?: string) {
	const env = { ...process.env };
	if (pathPrefix) env.PATH = `${pathPrefix}${path.delimiter}${process.env.PATH ?? ""}`;
	// One probe at a time per row; the fixture's own START_WAIT_MS bounds how long it waits for the read.
	const child = Bun.spawn([process.execPath, PROBE, repo, pidsFile, mode, String(BOUND_MS), segments], {
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.split("\n").find(text => text.startsWith(`${MARKER} `));
	const report = line ? (JSON.parse(line.slice(MARKER.length + 1)) as Report) : undefined;
	return { exitCode, stderr: exitCode === 0 ? "" : stderr.slice(-2000), report };
}

function byRole(report: Report | undefined, role: string): Tracked | undefined {
	return report?.tracked.find(t => t.role === role);
}

function gone(report: Report | undefined, t: Tracked | undefined): boolean | "untracked" {
	if (!report || !t) return "untracked";
	return typeof report.goneAfterMs?.[String(t.pid)] === "number";
}

function killAll(report: Report | undefined): void {
	for (const t of report?.tracked ?? []) if (alive(t.pid)) process.kill(t.pid, "SIGKILL");
}

/** A repository with one commit on `main`, then checked out on `feature`; `reftable` picks the ref storage. */
function repository(dir: string, reftable = false): string {
	const repo = path.join(dir, "repo");
	fs.mkdirSync(repo);
	const init = Bun.spawnSync(
		[realGit(), "init", "-q", "-b", "main", ...(reftable ? ["--ref-format=reftable"] : []), repo],
		{ stdout: "pipe", stderr: "pipe" },
	);
	if (init.exitCode !== 0) throw new Error(`UNKNOWN: git init failed: ${init.stderr.toString()}`);
	fs.writeFileSync(path.join(repo, "a"), "a\n");
	git(repo, "add", "a");
	git(repo, "commit", "-qm", "a");
	git(repo, "checkout", "-q", "-b", "feature");
	return repo;
}

describe.skipIf(process.platform === "win32")("the child processes of a status line's reads, after dispose", () => {
	it("ends the fsmonitor hook a git status started with the git", async () => {
		using dir = TempDir.createSync("@omp-status-child-reads-hook-");
		const repo = repository(dir.path());
		const pids = path.join(dir.path(), "hook.pids");
		const hook = path.join(dir.path(), "hook.sh");
		sleeper(hook, pids, true);
		git(repo, "config", "core.fsmonitor", hook);
		const { exitCode, stderr, report } = await runProbe(repo, pids, "wait", "git");
		try {
			const hookT = byRole(report, "recorded");
			const gitT = byRole(report, "parent");
			expect({
				exitCode,
				stderr,
				started: report?.started,
				// Controls: the probe saw both processes running before the dispose, and the git itself ended.
				gitCmd: gitT?.cmd.includes("status") ?? false,
				aliveBefore: [hookT?.aliveBefore, gitT?.aliveBefore],
				gitGone: gone(report, gitT),
				hookGone: gone(report, hookT),
			}).toEqual({
				exitCode: 0,
				stderr: "",
				started: true,
				gitCmd: true,
				aliveBefore: [true, true],
				gitGone: true,
				hookGone: true,
			});
		} finally {
			killAll(report);
		}
	}, 90_000);

	it("ends a submodule's git status child with the superproject's git status", async () => {
		using dir = TempDir.createSync("@omp-status-child-reads-sub-");
		const sub = path.join(dir.path(), "sub");
		const sup = path.join(dir.path(), "super");
		const pids = path.join(dir.path(), "hook.pids");
		const hook = path.join(dir.path(), "hook.sh");
		fs.mkdirSync(sub);
		fs.mkdirSync(sup);
		git(sub, "init", "-q");
		fs.writeFileSync(path.join(sub, "s"), "s\n");
		git(sub, "add", "s");
		git(sub, "commit", "-qm", "s");
		git(sup, "init", "-q");
		fs.writeFileSync(path.join(sup, "t"), "t\n");
		git(sup, "add", "t");
		git(sup, "commit", "-qm", "t");
		git(sup, "submodule", "add", "-q", sub, "sub");
		git(sup, "commit", "-qm", "sub");
		sleeper(hook, pids, true);
		git(path.join(sup, "sub"), "config", "core.fsmonitor", hook);
		const { exitCode, stderr, report } = await runProbe(sup, pids, "wait", "git");
		try {
			const subT = byRole(report, "parent");
			const topT = byRole(report, "grandparent");
			expect({
				exitCode,
				stderr,
				started: report?.started,
				// Controls: the submodule child and the superproject's git were seen, and the superproject's git ended.
				subCmd: subT?.cmd.includes("--porcelain=2") ?? false,
				topCmd: topT?.cmd.includes("--no-optional-locks") ?? false,
				topGone: gone(report, topT),
				subGone: gone(report, subT),
				hookGone: gone(report, byRole(report, "recorded")),
			}).toEqual({
				exitCode: 0,
				stderr: "",
				started: true,
				subCmd: true,
				topCmd: true,
				topGone: true,
				subGone: true,
				hookGone: true,
			});
		} finally {
			killAll(report);
		}
	}, 90_000);

	/** Five probes in `mode`; counts the git status children that ran and that outlived their probe. */
	async function exitTrials(
		mode: string,
		ignoreTerm = false,
	): Promise<{ trials: number; started: number; survivors: number }> {
		let started = 0;
		let survivors = 0;
		const trials = 5;
		for (let i = 0; i < trials; i++) {
			using dir = TempDir.createSync("@omp-status-child-reads-exit-");
			const repo = repository(dir.path());
			const bin = path.join(dir.path(), "bin");
			const pids = path.join(dir.path(), "status.pids");
			fs.mkdirSync(bin);
			slowGit(bin, pids, "status", ignoreTerm);
			const { report } = await runProbe(repo, pids, mode, "git", bin);
			const t = byRole(report, "recorded");
			if (t?.aliveBefore) started++;
			// The probe process has exited. A signal it sent just before its exit is still being delivered to another
			// process, whose end no fake clock or promise here can observe: give it 1 s of real time before reading.
			await Bun.sleep(1_000);
			if (t && alive(t.pid)) {
				survivors++;
				process.kill(t.pid, "SIGKILL");
			}
		}
		return { trials, started, survivors };
	}

	it("leaves no git status child when the process exits in the tick of the dispose", async () => {
		expect(await exitTrials("exit-now")).toEqual({ trials: 5, started: 5, survivors: 0 });
	}, 120_000);

	it("control: dispose, 300 ms, exit leaves no git status child", async () => {
		expect(await exitTrials("exit-after")).toEqual({ trials: 5, started: 5, survivors: 0 });
	}, 120_000);

	it("a postmortem exit awaits the dispose until a git that ignores SIGTERM is killed", async () => {
		// The SIGTERM at the abort does not end this git; only the read's SIGKILL after its 5 s grace does, so the
		// exit must wait for that.
		expect(await exitTrials("postmortem", true)).toEqual({ trials: 5, started: 5, survivors: 0 });
	}, 300_000);

	it("ends the PR segment's gh pr view lookup", async () => {
		using dir = TempDir.createSync("@omp-status-child-reads-gh-");
		const repo = repository(dir.path());
		const bin = path.join(dir.path(), "bin");
		const pids = path.join(dir.path(), "gh.pids");
		fs.mkdirSync(bin);
		sleeper(path.join(bin, "gh"), pids, false);
		const { exitCode, stderr, report } = await runProbe(repo, pids, "wait", "pr", bin);
		try {
			const ghT = byRole(report, "recorded");
			expect({
				exitCode,
				stderr,
				// Control: the status line started the gh lookup and it ran before the dispose.
				started: report?.started,
				aliveBefore: ghT?.aliveBefore,
				ghGone: gone(report, ghT),
			}).toEqual({ exitCode: 0, stderr: "", started: true, aliveBefore: true, ghGone: true });
		} finally {
			killAll(report);
		}
	}, 90_000);

	/**
	 * A reftable repository whose git sleeps on `words`, read by the status line's `segments`. The git runner's own
	 * 5 s deadline would end the git too: the bound sits below it, so only the abort can pass the row.
	 */
	async function reftableRow(words: string, segments: string) {
		using dir = TempDir.createSync("@omp-status-child-reads-reftable-");
		const repo = repository(dir.path(), true);
		const bin = path.join(dir.path(), "bin");
		const pids = path.join(dir.path(), "ref.pids");
		fs.mkdirSync(bin);
		slowGit(bin, pids, words);
		// The PR lookup after the default-branch read must not reach a real gh.
		fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		if (words.includes("origin")) {
			git(repo, "remote", "add", "origin", repo);
			git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
			git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		}
		const { exitCode, stderr, report } = await runProbe(repo, pids, "wait", segments, bin);
		try {
			const t = byRole(report, "recorded");
			return {
				exitCode,
				stderr,
				started: report?.started,
				// Control: the git the read started ran before the dispose.
				aliveBefore: t?.aliveBefore,
				gone: gone(report, t),
			};
		} finally {
			killAll(report);
		}
	}

	it("ends a reftable repository's HEAD read", async () => {
		expect(await reftableRow("symbolic-ref HEAD", "git")).toEqual({
			exitCode: 0,
			stderr: "",
			started: true,
			aliveBefore: true,
			gone: true,
		});
	}, 90_000);

	it("ends a reftable repository's default-branch read", async () => {
		expect(await reftableRow("refs/remotes/origin/HEAD", "pr")).toEqual({
			exitCode: 0,
			stderr: "",
			started: true,
			aliveBefore: true,
			gone: true,
		});
	}, 90_000);
});

describe.skipIf(process.platform === "win32")("an aborted native git read", () => {
	/** `read` (a `call:` of the probe) over a repository whose git sleeps on `words`; the probe aborts it. */
	async function abortedCall(read: string, words: string, reftable = false) {
		using dir = TempDir.createSync("@omp-status-child-reads-call-");
		const repo = repository(dir.path(), reftable);
		fs.writeFileSync(path.join(repo, "untracked"), "u\n");
		if (words.includes("origin")) {
			git(repo, "remote", "add", "origin", repo);
			git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
			git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		}
		const bin = path.join(dir.path(), "bin");
		const pids = path.join(dir.path(), "call.pids");
		fs.mkdirSync(bin);
		slowGit(bin, pids, words);
		const { exitCode, stderr, report } = await runProbe(repo, pids, "wait", `call:${read}`, bin);
		try {
			const t = byRole(report, "recorded");
			const result = report?.callResult as { rejected?: boolean } | string | undefined;
			return {
				exitCode,
				stderr,
				started: report?.started,
				// Control: the git the read started ran before the abort.
				aliveBefore: t?.aliveBefore,
				gone: gone(report, t),
				rejected: typeof result === "object" && result?.rejected === true,
			};
		} finally {
			killAll(report);
		}
	}

	const ended = { exitCode: 0, stderr: "", started: true, aliveBefore: true, gone: true, rejected: true };

	for (const [read, words, reftable] of [
		["gitStatusSummary", "status", false],
		["gitStatusPorcelain", "status", false],
		["portableStatusSummary", "status", false],
		["portableStatusPorcelain", "status", false],
		["gitModelRefresh", "status", false],
		["gitLsFiles", "ls-files", false],
		["portableLsFiles", "ls-files", false],
		["gitHead", "symbolic-ref HEAD", true],
		["gitDefaultBranch", "refs/remotes/origin/HEAD", true],
	] as const) {
		it(`${read} ends its git and rejects`, async () => {
			expect(await abortedCall(read, words, reftable)).toEqual(ended);
		}, 90_000);
	}
});
