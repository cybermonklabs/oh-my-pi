/**
 * The status line's git facts come from background reads: a cold paint shows
 * nothing until the read lands, repaints reuse the facts until a run starts, a
 * turn ends or a user command finishes (reads at most one interval apart; a
 * skipped one runs once the run yields), and a cwd change drops the old
 * repository's facts.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import * as utils from "@oh-my-pi/pi-utils";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import {
	bar,
	type GitStatus,
	gitRepo,
	mockRepos,
	paint,
	PR_7,
	refHead,
	useInMemorySettings,
} from "./helpers/ucodingagen13";

/** The status line's least time between two git/jj reads (`VCS_READ_INTERVAL_MS`). */
const READ_INTERVAL_MS = 5_000;
const gitBar = bar(["git"]);

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** A git line at `cwd` on `branch`; the returned `emit` fires session events. */
function gitLine(cwd: string, branch: string | (() => string), statusSummary?: () => Promise<GitStatus | null>) {
	vi.spyOn(utils, "getProjectDir").mockReturnValue(cwd);
	mockRepos(gitRepo(cwd, () => refHead(typeof branch === "string" ? branch : branch()), statusSummary));
	let listener: (event: { type: string }) => void = () => {};
	const session = statusSession({
		subscribe: (next: typeof listener) => {
			listener = next;
			return () => {};
		},
	});
	const line = statusLine(session, gitBar);
	/** Emit `type`, let it settle, then repaint and let the started read land. */
	const emit = async (type: string) => {
		listener({ type });
		await flushStatus();
		return paint(line);
	};
	return { line, emit };
}

function statuses(...results: GitStatus[]) {
	const fn = vi.fn<() => Promise<GitStatus | null>>();
	for (const result of results) fn.mockResolvedValueOnce(result);
	return fn;
}

describe("status line VCS refresh", () => {
	it("shows git facts once the cold paint's background read lands", async () => {
		const status = Promise.withResolvers<GitStatus | null>();
		const { line } = gitLine("/repo/cold", "cold-branch", () => status.promise);
		expect(lineText(line)).not.toContain("cold-branch");
		status.resolve({ staged: 2, unstaged: 0, untracked: 0 });
		await flushStatus();
		const text = lineText(line);
		expect(text).toContain("cold-branch");
		expect(text).toContain("+2");
	});

	it("reads nothing while the terminal shows the checkout itself", async () => {
		const statusSummary = statuses({ staged: 1, unstaged: 0, untracked: 0 });
		const { line } = gitLine("/repo/homed", "homed-branch", statusSummary);
		line.setCheckoutHomed(true);
		expect(await paint(line)).not.toContain("homed-branch");
		expect(statusSummary).not.toHaveBeenCalled();
		// Turning it off reads the checkout here again.
		line.setCheckoutHomed(false);
		expect(await paint(line)).toContain("homed-branch");
		expect(statusSummary).toHaveBeenCalledTimes(1);
	});

	it("re-reads working-tree counts when a run starts and when a turn ends, not on repaints", async () => {
		vi.useFakeTimers();
		const statusSummary = statuses(
			{ staged: 1, unstaged: 0, untracked: 0 },
			{ staged: 0, unstaged: 7, untracked: 0 },
			{ staged: 0, unstaged: 0, untracked: 3 },
		);
		const { line, emit } = gitLine("/repo/turns", "main", statusSummary);
		expect(await paint(line)).toContain("+1");

		// Repaints and other session events reuse the facts.
		line.refresh();
		await emit("message_end");
		expect(statusSummary).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await emit("turn_end")).toContain("*7");
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await emit("agent_start")).toContain("?3");
		expect(statusSummary).toHaveBeenCalledTimes(3);
	});

	it("reads at most once per interval and runs a skipped read once the run yields", async () => {
		vi.useFakeTimers();
		const statusSummary = statuses(
			{ staged: 1, unstaged: 0, untracked: 0 },
			{ staged: 0, unstaged: 4, untracked: 0 },
		);
		const { line, emit } = gitLine("/repo/busy", "main", statusSummary);
		await paint(line);

		// A turn ending right after the last read does not read again.
		await emit("turn_end");
		expect(statusSummary).toHaveBeenCalledTimes(1);

		// The run yields: the skipped read runs once the interval is up.
		await emit("agent_end");
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await paint(line)).toContain("*4");
		expect(statusSummary).toHaveBeenCalledTimes(2);
	});

	it("re-reads git facts after a user command", async () => {
		vi.useFakeTimers();
		let branch = "before";
		const { line } = gitLine("/repo/head", () => branch);
		expect(await paint(line)).toContain("before");
		branch = "after";
		line.refreshVcs();
		// Right after the last read: the command's read waits out the interval.
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await paint(line)).toContain("after");
	});

	it("drops the old repository's facts when the cwd moves", async () => {
		let cwd = "/repo/a";
		vi.spyOn(utils, "getProjectDir").mockImplementation(() => cwd);
		const repos: Record<string, VcsRepo> = {
			"/repo/a": gitRepo("/repo/a", () => refHead("branch-a")),
			"/repo/b": gitRepo("/repo/b", () => refHead("branch-b")),
		};
		mockRepos(dir => repos[dir] ?? null);
		const line = statusLine(statusSession(), gitBar);
		expect(await paint(line)).toContain("branch-a");

		cwd = "/repo/b";
		line.invalidateVcs();
		expect(lineText(line)).not.toContain("branch-a");
		await flushStatus();
		expect(lineText(line)).toContain("branch-b");

		// A cwd without a repository shows no git facts.
		cwd = "/no/repo";
		line.invalidateVcs();
		expect(await paint(line)).not.toContain("branch-");
	});
});

describe("status line git-status refresh backs off on sustained cost", () => {
	it("keeps a one-off slow call at the floor, widens on sustained cost, and resets on invalidation", async () => {
		let now = 10_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const warn = vi.spyOn(utils.logger, "warn").mockImplementation(() => {});
		const statusSummary = vi.fn<() => Promise<GitStatus | null>>();
		const { line, emit } = gitLine("/repo/slow", "main", statusSummary);

		const runSlowCall = async (durationMs: number) => {
			const before = statusSummary.mock.calls.length;
			const deferred = Promise.withResolvers<GitStatus | null>();
			statusSummary.mockReturnValueOnce(deferred.promise);
			await emit("turn_end");
			expect(statusSummary.mock.calls.length).toBe(before + 1);
			now += durationMs;
			deferred.resolve({ staged: 0, unstaged: 0, untracked: 0 });
			await flushStatus();
		};
		const expectCached = async () => {
			const before = statusSummary.mock.calls.length;
			await emit("turn_end");
			expect(statusSummary.mock.calls.length).toBe(before);
		};

		// The replacement model reads on events, not on repaint. Its 5 s floor is measured from the start.
		await runSlowCall(4_000);
		now += 999;
		await expectCached();
		now += 2;
		await runSlowCall(5_000);

		// Unequal 4 s and 5 s calls defer status work for 20 s, not the latest sample's 25 s.
		now += 15_000;
		await expectCached();
		now += 5_001;
		await runSlowCall(4_000);
		now += 20_001;
		// The 5 s then 4 s pair must also use 20 s, not the preceding sample's 25 s.
		await runSlowCall(4_000);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith("status-line.git-status-slow", {
			cwd: "/repo/slow",
			elapsedMs: 4_000,
			nextRefreshMs: READ_INTERVAL_MS - 4_000,
		});

		// Explicit checkout invalidation bypasses the delay and drops the previous cost sample.
		line.invalidateVcs();
		await runSlowCall(4_000);
		now += 1_001;
		await runSlowCall(0);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("shows a newly visible PR during slow-status backoff without losing the owed status refresh", async () => {
		vi.useFakeTimers({ now: 10_000_000 });
		vi.spyOn(utils.logger, "warn").mockImplementation(() => {});
		const first = Promise.withResolvers<GitStatus | null>();
		const second = Promise.withResolvers<GitStatus | null>();
		const statusSummary = vi
			.fn<() => Promise<GitStatus | null>>()
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise)
			.mockResolvedValue({ staged: 0, unstaged: 0, untracked: 3 });
		const { line, emit } = gitLine("/repo/slow-pr", "feature/slow", statusSummary);
		const repo = gitRepo("/repo/slow-pr", () => refHead("feature/slow"), statusSummary, {
			defaultBranch: async () => "main",
		});
		vi.spyOn(vcs, "git").mockReturnValue(repo.asGit());
		const lookup = vi.spyOn(statusLineHost, "lookupPullRequest").mockResolvedValue(PR_7);

		await paint(line);
		vi.advanceTimersByTime(4_000);
		first.resolve({ staged: 2, unstaged: 0, untracked: 0 });
		await flushStatus();
		vi.advanceTimersByTime(1_001);
		await emit("turn_end");
		vi.advanceTimersByTime(4_000);
		second.resolve({ staged: 0, unstaged: 7, untracked: 0 });
		await flushStatus();
		expect(statusSummary).toHaveBeenCalledTimes(2);
		expect(lookup).not.toHaveBeenCalled();

		// A yielded run already owes fresh counts at the 20 s adaptive deadline.
		await emit("turn_end");
		await emit("agent_end");
		line.previewSettings(bar(["git", "pr"]));
		const withPr = await paint(line);
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(withPr).toContain("#7");
		expect(withPr).toContain("*7");
		expect(statusSummary).toHaveBeenCalledTimes(2);

		vi.advanceTimersByTime(19_999);
		expect(await paint(line)).toContain("*7");
		expect(statusSummary).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(1);
		const refreshed = await paint(line);
		expect(refreshed).toContain("?3");
		expect(refreshed).toContain("#7");
		expect(statusSummary).toHaveBeenCalledTimes(3);
		expect(lookup).toHaveBeenCalledTimes(1);
	});
});
