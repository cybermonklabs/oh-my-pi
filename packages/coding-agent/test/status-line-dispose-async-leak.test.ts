/**
 * Regression: the status line's background reads (git status, `gh pr view`)
 * outlive `dispose()`. A late result then reached the host after tests reset
 * the global settings (or after the session's status line was replaced),
 * hitting the settings proxy and throwing "Settings not initialized".
 *
 * Contract: after `dispose()`, a background read that resolves later neither
 * reports to the host (`onPullRequest`) nor publishes new facts, the git work
 * the read still runs (the label, `git status`, the default branch) is
 * aborted, a `git status` still running is stopped (it would outlive the
 * line), also when the process exits right after dispose(), the read starts
 * nothing after the await it was in, and no later paint starts a read.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Subprocess } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { OWN_PROCESS_PROBE } from "./helpers/own-process";
import { flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import {
	bar,
	CLEAN,
	type GitStatus,
	gitRepo,
	mockRepos,
	PR_7,
	paint,
	refHead,
	useInMemorySettings,
} from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	vi.restoreAllMocks();
});

/** A disposed line on `feature/x` whose PR lookup answers `result` only once `release()` runs. */
async function disposeDuringLookup(
	result: { exitCode: number; stdout: string; stderr: string },
	afterDispose = () => {},
) {
	mockRepos(gitRepo("/repo/dispose", () => refHead("feature/x")));
	const ghStarted = Promise.withResolvers<void>();
	const releaseGh = Promise.withResolvers<void>();
	vi.spyOn(github, "run").mockImplementation(async () => {
		ghStarted.resolve();
		await releaseGh.promise;
		return result;
	});
	const line = statusLine(statusSession(), bar(["git", "pr"]));
	const onPullRequest = vi.fn();
	line.onPullRequest = onPullRequest;
	lineText(line);
	await ghStarted.promise;
	const before = line.facts();
	line.dispose();
	afterDispose();
	releaseGh.resolve();
	await flushStatus();
	return { line, before, onPullRequest };
}

/** A process by pid and start time (`/proc/<pid>/stat` field 22): a reused pid has another start time. */
interface ProcessId {
	pid: number;
	start: string;
}

/** State, parent and start time of `pid`, from Linux's `/proc`. */
function procStat(pid: number): { state: string; parent: number; start: string } | undefined {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		// The command name (field 2) is in parentheses and may hold spaces.
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { state: fields[0] ?? "", parent: Number(fields[1]), start: fields[19] ?? "" };
	} catch {
		return undefined;
	}
}

/** The `git status` processes whose working directory is `dir`, from Linux's `/proc`. */
function gitStatusIn(dir: string): ProcessId[] {
	const found: ProcessId[] = [];
	for (const entry of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			if (fs.readlinkSync(`/proc/${entry}/cwd`) !== dir) continue;
			const argv = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
			if (path.basename(argv[0] ?? "") !== "git" || !argv.includes("status")) continue;
			const stat = procStat(Number(entry));
			if (stat) found.push({ pid: Number(entry), start: stat.start });
		} catch {
			// The process ended, or is not ours to read.
		}
	}
	return found;
}

/** Whether `id` still runs, or is a child of `caller` not yet reaped; an adopted zombie has exited. */
function running(id: ProcessId, caller: number): boolean {
	const stat = procStat(id.pid);
	return stat !== undefined && stat.start === id.start && (stat.state !== "Z" || stat.parent === caller);
}

/** The row that runs the status line for the git status row below, in a process of its own ({@link startCaller}). */
const CALLER_PROBE = "the status line over a held git status, in a process of its own";

/**
 * A `bun test` process that runs {@link CALLER_PROBE} over the repository `root`: it paints a line that reads git
 * status there and disposes the line once its input closes. Then it exits at once if `exitAtDispose`, and otherwise
 * passes if the status call settles. The output resolves once the process ends.
 */
function startCaller(
	root: string,
	exitAtDispose: boolean,
): { process: Subprocess<"pipe", "pipe", "pipe">; output: Promise<string> } {
	// The limit scripts/ci-test-ts.ts gives `bun test`: without it a hook that sets none of its own gets Bun's 5 s.
	const timeoutMs = (Number(process.env.OMP_TEST_TIMEOUT) || 30) * 1000;
	const caller = Bun.spawn(
		[
			process.execPath,
			"test",
			import.meta.path,
			"--test-name-pattern",
			RegExp.escape(CALLER_PROBE),
			`--timeout=${timeoutMs}`,
		],
		{
			// The package's own bunfig.toml decides what a `bun test` started here preloads.
			cwd: path.join(import.meta.dir, ".."),
			env: {
				...process.env,
				OMP_TEST_OWN_PROCESS_PROBE: CALLER_PROBE,
				OMP_TEST_STATUS_CALLER_ROOT: root,
				OMP_TEST_STATUS_CALLER_EXIT: exitAtDispose ? "1" : "0",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const output = Promise.all([new Response(caller.stdout).text(), new Response(caller.stderr).text()]).then(
		([stdout, stderr]) => `${stdout}\n${stderr}`,
	);
	return { process: caller, output };
}

/**
 * Teardown of the caller process and the `git status` processes it started: `held`, and those `scan` finds. It ends
 * at the first pass that finds the caller gone and none of them running. Each pass before it opens the FIFO, so a
 * reader blocked on it reads end of file, and from 5 s on kills every such git still running, late ones included.
 *
 * From 30 s on a pass first kills and reaps the caller, which then starts no git; so does the pass at the cutoff,
 * 40 s, though no pass came between. The cutoff pass then scans, kills the git it finds running (git runs in process
 * groups of its own, which the caller's end does not stop), and reports them. `elapsed` reads the time since teardown
 * started.
 */
async function release(
	fifo: string,
	scan: () => ProcessId[],
	held: ProcessId[],
	caller: Subprocess,
	elapsed: () => number = sinceNow(),
): Promise<{ callerKilled: boolean; left: ProcessId[] }> {
	// Known identities, so a killed git of the caller still counts until it is reaped.
	const seen = [...held];
	let callerKilled = false;
	for (;;) {
		const time = elapsed();
		if (time >= 30_000 && caller.exitCode === null && caller.signalCode === null) {
			// The caller goes first: after it, no git starts.
			caller.kill("SIGKILL");
			await caller.exited;
			callerKilled = true;
		}
		// Read before the scan: a caller that is gone starts no git after it.
		const gone = caller.exitCode !== null || caller.signalCode !== null;
		for (const id of scan()) {
			if (!seen.some(known => known.pid === id.pid && known.start === id.start)) seen.push(id);
		}
		const live = seen.filter(id => running(id, caller.pid));
		if (gone && live.length === 0) return { callerKilled, left: live };
		try {
			fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
		} catch {
			// ENXIO until a reader has the FIFO open.
		}
		if (time >= 5_000) {
			for (const id of live) {
				try {
					process.kill(id.pid, "SIGKILL");
				} catch {
					// It ended after the check.
				}
			}
		}
		if (time >= 40_000) return { callerKilled, left: live };
		await Bun.sleep(10);
	}
}

/** The milliseconds since this call, on the real clock. */
function sinceNow(): () => number {
	const started = Date.now();
	return () => Date.now() - started;
}

/** `repository` with a count of its `statusSummary` calls not yet settled. */
function countOpenStatus(repository: VcsRepo): { repository: VcsRepo; open: () => number } {
	let open = 0;
	const counted = new Proxy(repository, {
		get(target, key) {
			const value: unknown = Reflect.get(target, key, target);
			if (key === "statusSummary") {
				return (...args: Parameters<VcsRepo["statusSummary"]>) => {
					open++;
					return target.statusSummary(...args).finally(() => {
						open--;
					});
				};
			}
			// The native methods need their own receiver.
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { repository: counted, open: () => open };
}

/** A line on `feature/x` showing its PR, held in its default-branch read until `answer()` runs. */
async function holdDefaultBranch() {
	const started = Promise.withResolvers<unknown>();
	const answer = Promise.withResolvers<string | null>();
	mockRepos(gitRepo("/repo/default-branch", () => refHead("feature/x")));
	vi.spyOn(vcs, "git").mockReturnValue({
		defaultBranch: (signal?: unknown) => {
			started.resolve(signal);
			return answer.promise;
		},
		linkedWorktree: () => null,
	} as unknown as VcsGitRepo);
	const run = vi.spyOn(github, "run").mockResolvedValue(PR_7);
	const line = statusLine(statusSession(), bar(["git", "pr"]));
	lineText(line);
	const signal = await started.promise;
	return { line, signal, run, answer: (branch: string) => answer.resolve(branch) };
}

/**
 * Whether `done()` holds within `ms`, polling on the real clock: it watches another process start and end,
 * which no promise or event of this one reports.
 */
async function within(ms: number, done: () => boolean): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(20);
	}
	return true;
}

/**
 * A line in a caller process ({@link startCaller}) paints while its `git status` is held on a FIFO `info/exclude`;
 * the row disposes the line and checks that git stops. With `exitAtDispose` the caller exits right after dispose(),
 * before its status call settles. The caller runs in a process of its own, which teardown can stop: a git that a
 * caller in this process started after teardown gave up would outlive the row.
 */
async function disposeHeldStatus(exitAtDispose: boolean): Promise<void> {
	using dir = TempDir.createSync("omp-status-dispose-");
	const root = fs.realpathSync(dir.path());
	expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
	// git status reads `.git/info/exclude`: as a FIFO nothing writes, it holds the read open.
	const exclude = path.join(root, ".git", "info", "exclude");
	fs.mkdirSync(path.dirname(exclude), { recursive: true });
	fs.rmSync(exclude, { force: true });
	expect(Bun.spawnSync(["mkfifo", exclude]).exitCode).toBe(0);
	const caller = startCaller(root, exitAtDispose);
	let disposed = false;
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		caller.process.stdin.end();
	};
	let held: ProcessId[] = [];
	let teardown = { callerKilled: false, left: [] as ProcessId[] };
	try {
		// A loaded machine can take seconds to start bun and git; the bound only limits a failure.
		const started = await within(60_000, () => {
			held = gitStatusIn(root);
			return held.length > 0;
		});
		expect(started).toBe(true);
		dispose();
		expect(await within(5_000, () => !held.some(id => running(id, caller.process.pid)))).toBe(true);
	} finally {
		dispose();
		teardown = await release(exclude, () => gitStatusIn(root), held, caller.process);
	}
	expect(teardown.left).toEqual([]);
	expect(teardown.callerKilled).toBe(false);
	const output = await caller.output;
	expect(await caller.process.exited, output).toBe(0);
	// A caller that exits at dispose() prints no results; one that stays passes only once its status call settled.
	if (exitAtDispose) return;
	// Exactly the caller row ran, and passed.
	expect(output).toMatch(/^\s*1 pass$/m);
	expect(output).toMatch(/^\s*0 fail$/m);
}

describe("status line dispose guards background reads", () => {
	it("drops a PR lookup that resolves after dispose()", async () => {
		const { line, before, onPullRequest } = await disposeDuringLookup(PR_7);
		expect(onPullRequest).not.toHaveBeenCalled();
		expect(line.facts()).toBe(before);
	});

	it("drops a PR lookup that resolves after the file reset the global settings", async () => {
		try {
			const { onPullRequest } = await disposeDuringLookup(
				{ exitCode: 1, stdout: "", stderr: "" },
				resetSettingsForTest,
			);
			expect(onPullRequest).not.toHaveBeenCalled();
		} finally {
			await Settings.init({ inMemory: true });
		}
	});

	it("gives each git status read its own abort signal and aborts the one in flight at dispose()", async () => {
		const signals: (AbortSignal | undefined)[] = [];
		const second = Promise.withResolvers<GitStatus | null>();
		mockRepos(
			gitRepo(
				"/repo/signals",
				() => refHead("main"),
				(signal?: AbortSignal) => {
					signals.push(signal);
					return signals.length === 1 ? Promise.resolve(CLEAN) : second.promise;
				},
			),
		);
		const line = statusLine(statusSession(), bar(["git"]));
		try {
			await paint(line);
			line.invalidateVcs();
			lineText(line);
			await flushStatus();
			expect(signals).toHaveLength(2);
			const [done, inFlight] = signals;
			expect(inFlight).toBeInstanceOf(AbortSignal);
			// The native binding keeps a callback for each signal it is handed: a signal shared by every read would
			// gather one per read.
			expect(inFlight).not.toBe(done);
			line.dispose();
			expect(inFlight?.aborted).toBe(true);
			expect(done?.aborted).toBe(false);
		} finally {
			line.dispose();
			second.resolve(CLEAN);
			await flushStatus();
		}
	});

	it("starts no repository read from a paint after dispose()", async () => {
		const statusSummary = vi.fn(async () => CLEAN);
		mockRepos(gitRepo("/repo/after-dispose", () => refHead("main"), statusSummary));
		const line = statusLine(statusSession(), bar(["git"]));
		await paint(line);
		const probes = vi.mocked(vcs.repoForDisplay).mock.calls.length;
		expect(probes).toBeGreaterThan(0);
		expect(statusSummary).toHaveBeenCalledTimes(1);
		line.dispose();
		line.invalidateVcs();
		lineText(line);
		await flushStatus();
		expect(vi.mocked(vcs.repoForDisplay).mock.calls.length).toBe(probes);
		expect(statusSummary).toHaveBeenCalledTimes(1);
	});

	it("starts no repository probe after a dispose() during the branch label read", async () => {
		const started = Promise.withResolvers<unknown>();
		const label = Promise.withResolvers<string | null>();
		const statusSummary = vi.fn(async () => CLEAN);
		const display = {
			kind: () => "jj",
			asGit: () => null,
			asJj: () => ({}),
			root: () => "/repo/label",
			label: (signal?: unknown) => {
				started.resolve(signal);
				return label.promise;
			},
			statusSummary,
		} as unknown as VcsRepo;
		const head = vi.fn(() => refHead("main"));
		mockRepos(gitRepo("/repo/label", head), display);
		const line = statusLine(statusSession(), bar(["git"]));
		try {
			lineText(line);
			const signal = await started.promise;
			const probes = head.mock.calls.length;
			line.dispose();
			label.resolve("my-bookmark");
			// Every promise chain the answer starts settles before a timer fires.
			await Bun.sleep(1);
			// The operational HEAD probe and the status read come after the label: a disposed line starts neither.
			expect(head.mock.calls.length).toBe(probes);
			expect(statusSummary).not.toHaveBeenCalled();
			expect(signal).toBeInstanceOf(AbortSignal);
			expect((signal as AbortSignal).aborted).toBe(true);
		} finally {
			line.dispose();
			label.resolve(null);
			await flushStatus();
		}
	});

	it("hands the default-branch read the abort signal and aborts it at dispose()", async () => {
		const { line, signal, answer } = await holdDefaultBranch();
		try {
			expect(signal).toBeInstanceOf(AbortSignal);
			expect((signal as AbortSignal).aborted).toBe(false);
			line.dispose();
			expect((signal as AbortSignal).aborted).toBe(true);
		} finally {
			line.dispose();
			answer("main");
			await flushStatus();
		}
	});

	it("starts no PR lookup once disposed during the default-branch read", async () => {
		const { line, run, answer } = await holdDefaultBranch();
		try {
			line.dispose();
			// `feature/x` is not the default branch: a live line would look its PR up now.
			answer("main");
			// Every promise chain the answer starts settles before a timer fires.
			await Bun.sleep(1);
			expect(run).not.toHaveBeenCalled();
		} finally {
			line.dispose();
		}
	});

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"stops a git status still running at dispose()",
		() => disposeHeldStatus(false),
		180_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"stops a git status still running when the process exits right after dispose()",
		() => disposeHeldStatus(true),
		180_000,
	);

	it.skipIf(process.platform !== "linux" || OWN_PROCESS_PROBE !== undefined)(
		"teardown stops the caller first when its first pass after 30 s is the cutoff",
		async () => {
			using dir = TempDir.createSync("omp-status-teardown-");
			const fifo = path.join(dir.path(), "fifo");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			// A caller that runs on, and a process it started that the scan finds.
			const caller = Bun.spawn(["sh", "-c", "sleep 60 & echo $! > child.pid; wait"], { cwd: dir.path() });
			const pidFile = path.join(dir.path(), "child.pid");
			const started = await within(
				60_000,
				() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n"),
			);
			expect(started).toBe(true);
			const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
			const child: ProcessId = { pid, start: procStat(pid)?.start ?? "" };
			// The first pass comes at 40.01 s: none came in the window from 30 s.
			const run = await release(
				fifo,
				() => (running(child, caller.pid) ? [child] : []),
				[],
				caller,
				() => 40_010,
			);
			const callerRan = caller.exitCode === null && caller.signalCode === null;
			if (callerRan) caller.kill("SIGKILL");
			const childEnded = await within(5_000, () => !running(child, caller.pid));
			if (!childEnded) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// It ended after the check.
				}
			}
			expect(callerRan).toBe(false);
			expect(run).toEqual({ callerKilled: true, left: [child] });
			expect(childEnded).toBe(true);
		},
		120_000,
	);

	it.skipIf(OWN_PROCESS_PROBE !== CALLER_PROBE)(
		CALLER_PROBE,
		async () => {
			const real = vcs.repo(process.env.OMP_TEST_STATUS_CALLER_ROOT ?? "");
			expect(real).not.toBeNull();
			const { repository, open } = countOpenStatus(real!);
			mockRepos(repository);
			const line = statusLine(statusSession(), bar(["git"]));
			try {
				lineText(line);
				// The row that started this process closes its input to dispose the line.
				await Bun.stdin.text();
				line.dispose();
				// As a test file ends right after the hook that disposes its lines: git must already be stopping.
				if (process.env.OMP_TEST_STATUS_CALLER_EXIT === "1") process.exit(0);
				expect(await within(60_000, () => open() === 0)).toBe(true);
			} finally {
				line.dispose();
				await flushStatus();
			}
		},
		120_000,
	);
});
