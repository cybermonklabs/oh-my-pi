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
 * line), the read starts nothing after the await it was in, and no later paint
 * starts a read.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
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

/** Whether `id` still runs, or is a child of this process not yet reaped; an adopted zombie has exited. */
function running(id: ProcessId): boolean {
	const stat = procStat(id.pid);
	return stat !== undefined && stat.start === id.start && (stat.state !== "Z" || stat.parent === process.pid);
}

/**
 * Teardown. It ends at the first pass that finds the status call settled and no `git status` in `root` running. Each
 * pass before it opens the FIFO, so a reader blocked on it reads end of file, and from 5 s on kills every such git
 * still running, late ones included. It gives up after 30 s: with every git it found killed, a status call still
 * unsettled then is stuck in this process and ends with it.
 */
async function release(
	fifo: string,
	root: string,
	held: ProcessId[],
	settled: () => boolean,
): Promise<{ settled: boolean; left: ProcessId[] }> {
	// Known identities, so a killed git of this process still counts until it is reaped.
	const seen = [...held];
	const started = Date.now();
	for (;;) {
		// Read before the scan: a settled call starts no git after it.
		const done = settled();
		for (const id of gitStatusIn(root)) {
			if (!seen.some(known => known.pid === id.pid && known.start === id.start)) seen.push(id);
		}
		const live = seen.filter(running);
		if ((done && live.length === 0) || Date.now() - started >= 30_000) return { settled: done, left: live };
		try {
			fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
		} catch {
			// ENXIO until a reader has the FIFO open.
		}
		if (Date.now() - started >= 5_000) {
			for (const id of live) {
				try {
					process.kill(id.pid, "SIGKILL");
				} catch {
					// It ended after the check.
				}
			}
		}
		await Bun.sleep(10);
	}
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

	it.skipIf(process.platform !== "linux")(
		"stops a git status still running at dispose()",
		async () => {
			using dir = TempDir.createSync("omp-status-dispose-");
			const root = fs.realpathSync(dir.path());
			expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
			// git status reads `.git/info/exclude`: as a FIFO nothing writes, it holds the read open.
			const exclude = path.join(root, ".git", "info", "exclude");
			fs.mkdirSync(path.dirname(exclude), { recursive: true });
			fs.rmSync(exclude, { force: true });
			expect(Bun.spawnSync(["mkfifo", exclude]).exitCode).toBe(0);
			const real = vcs.repo(root);
			expect(real).not.toBeNull();
			const { repository, open } = countOpenStatus(real!);
			mockRepos(repository);
			const line = statusLine(statusSession(), bar(["git"]));
			let held: ProcessId[] = [];
			let teardown = { settled: false, left: [] as ProcessId[] };
			try {
				lineText(line);
				// A loaded machine can take seconds to start git; the bound only limits a failure.
				const started = await within(20_000, () => {
					held = gitStatusIn(root);
					return held.length > 0;
				});
				expect(started).toBe(true);
				line.dispose();
				expect(await within(5_000, () => !held.some(running))).toBe(true);
			} finally {
				line.dispose();
				teardown = await release(exclude, root, held, () => open() === 0);
				await flushStatus();
			}
			expect(teardown.left).toEqual([]);
			expect(teardown.settled).toBe(true);
		},
		90_000,
	);
});
