/**
 * Regression: the status line's git status child outlived the status line. `#getStatus` started the native status
 * read with no abort signal, `dispose()` did not stop it, and the native runner could not end a git it had started
 * before its own deadline. A test file whose last status line was disposed while that git ran left it running after
 * bun exited: the test harness found `git --no-optional-locks status --porcelain --untracked-files=normal` left over
 * after `test/modes/startup-no-tree-walk.test.ts`.
 *
 * Contract: `dispose()` aborts the status read in flight, the native runner then ends its git child, and a disposed
 * status line starts no new one.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { VcsGitRepo, VcsGitRepoInfo, VcsHeadState, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { StatusLineSettings } from "@oh-my-pi/pi-tui/status-line";
import { StatusLineComponent } from "@oh-my-pi/pi-tui/status-line";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";

type GitStatus = { staged: number; unstaged: number; untracked: number };

const PROBE = path.join(import.meta.dir, "fixtures", "status-line-git-status-dispose-probe.ts");
const MARKER = "STATUS-LINE-GIT-DISPOSE";
/** How long after the dispose the git child may still run. */
const BOUND_MS = 5_000;

const GIT_SEGMENT: StatusLineSettings = {
	preset: "custom",
	leftSegments: ["git"],
	rightSegments: [],
	separator: "powerline-thin",
	sessionAccent: false,
	transparent: false,
};

const fakeRefHead: VcsHeadState = { kind: "ref", branch: "main", refName: "refs/heads/main", commit: undefined };
const fakeRepoInfo: VcsGitRepoInfo = {
	commonDir: "/fake/.git",
	gitDir: "/fake/.git",
	gitEntryPath: "/fake/.git",
	headPath: "/fake/.git/HEAD",
	repoRoot: "/fake",
	isReftable: false,
};

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

function makeSession() {
	return {
		state: { messages: [], model: undefined },
		messages: [],
		model: undefined,
		systemPrompt: [],
		agent: { state: { tools: [] } },
		skills: [],
		isStreaming: false,
		isAutoThinking: false,
		autoResolvedThinkingLevel: () => undefined,
		isFastModeActive: () => false,
		isFastModeEnabled: () => false,
		getGoalModeState: () => null,
		getAsyncJobSnapshot: () => ({ running: [] }),
		modelRegistry: { isUsingSubscription: () => false },
		sessionManager: {
			getSessionName: () => "git status dispose test",
			getUsageStatistics: () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				orchestrationInput: 0,
				orchestrationOutput: 0,
				orchestrationCacheRead: 0,
				premiumRequests: 0,
				cost: 0,
			}),
		},
	} as unknown as ConstructorParameters<typeof StatusLineComponent>[0];
}

/** A git repository whose status read is `statusSummary`. */
function stubRepository(statusSummary: (signal?: AbortSignal) => Promise<GitStatus | null>): void {
	const gitRepository = {
		defaultBranch: async () => null,
		headSync: () => fakeRefHead,
		linkedWorktree: () => null,
		statusSummary,
	} as unknown as VcsGitRepo;
	const repository = {
		kind: () => "git",
		asGit: () => gitRepository,
		asJj: () => null,
		root: () => fakeRepoInfo.repoRoot,
		watchTarget: () => fakeRepoInfo.headPath,
		statusSummary,
	} as unknown as VcsRepo;
	vi.spyOn(vcs, "gitInfo").mockReturnValue(fakeRepoInfo);
	vi.spyOn(vcs, "git").mockReturnValue(gitRepository);
	vi.spyOn(vcs, "repo").mockReturnValue(repository);
	vi.spyOn(vcs, "repoForDisplay").mockReturnValue(repository);
}

function paintedStatusLine(): StatusLineComponent {
	const statusLine = new StatusLineComponent(makeSession(), statusLineHost);
	statusLine.updateSettings(GIT_SEGMENT);
	return statusLine;
}

/** Whether `pid` has not exited: a process that is gone, or a zombie, reads `false`. */
function running(pid: number): boolean {
	if (fs.existsSync("/proc/self/stat")) {
		let stat: string;
		try {
			stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		} catch {
			return false;
		}
		// The state letter follows the command name, which ends at the line's last ")".
		return stat[stat.lastIndexOf(")") + 2] !== "Z";
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A `git` that sleeps in place of `git status`, after it appends its pid to `pidFile`; anything else is real git. */
function slowStatusGit(realGit: string, pidFile: string): string {
	const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
	return [
		"#!/bin/sh",
		'for arg in "$@"; do',
		`\tif [ "$arg" = status ]; then echo $$ >> ${quote(pidFile)}; exec sleep 60; fi`,
		"done",
		`exec ${quote(realGit)} "$@"`,
		"",
	].join("\n");
}

describe("a status line's git status at dispose", () => {
	it("aborts the signal of the git status read in flight", () => {
		const signals: (AbortSignal | undefined)[] = [];
		stubRepository(signal => {
			signals.push(signal);
			return Promise.withResolvers<GitStatus | null>().promise;
		});
		const statusLine = paintedStatusLine();
		statusLine.getTopBorder(80);
		// The paint started one read; the dispose must abort it.
		const started = signals.length;
		statusLine.dispose();
		expect({ started, aborted: signals.map(signal => signal?.aborted ?? "no signal") }).toEqual({
			started: 1,
			aborted: [true],
		});
	});

	it("starts no git status read once disposed", () => {
		const statusSummary = vi.fn((_signal?: AbortSignal) => Promise.withResolvers<GitStatus | null>().promise);
		stubRepository(statusSummary);
		// Control: the same paint on a live status line starts a read.
		const live = paintedStatusLine();
		live.getTopBorder(80);
		const liveReads = statusSummary.mock.calls.length;
		live.dispose();

		const disposed = paintedStatusLine();
		disposed.dispose();
		disposed.getTopBorder(80);
		expect({ liveReads, readsAfter: statusSummary.mock.calls.length }).toEqual({ liveReads: 1, readsAfter: 1 });
	});

	it("ends its real git status child when disposed, the git slowed to outlast the bound", async () => {
		const realGit = Bun.which("git");
		if (!realGit) throw new Error("UNKNOWN: no git on PATH for the slow git to wrap");
		using dir = TempDir.createSync("@omp-status-line-git-dispose-");
		const repo = path.join(dir.path(), "repo");
		const bin = path.join(dir.path(), "bin");
		const pidFile = path.join(dir.path(), "status.pids");
		fs.mkdirSync(bin);
		const init = Bun.spawnSync([realGit, "init", "-q", repo], { stdout: "pipe", stderr: "pipe" });
		if (init.exitCode !== 0) throw new Error(`git init failed: ${init.stderr.toString()}`);
		fs.writeFileSync(path.join(bin, "git"), slowStatusGit(realGit, pidFile), { mode: 0o755 });

		const probe = Bun.spawn([process.execPath, PROBE, repo, pidFile, String(BOUND_MS)], {
			env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const recorded = () =>
			fs.existsSync(pidFile)
				? fs
						.readFileSync(pidFile, "utf8")
						.split("\n")
						.filter(line => line.trim() !== "")
						.map(Number)
				: [];
		try {
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(probe.stdout).text(),
				new Response(probe.stderr).text(),
				probe.exited,
			]);
			const line = stdout.split("\n").find(text => text.startsWith(`${MARKER} `));
			const report = line
				? (JSON.parse(line.slice(MARKER.length + 1)) as {
						pid?: number;
						runningBeforeDispose?: boolean;
						goneAfterMs?: number | null;
					})
				: undefined;
			expect({
				exitCode,
				stderr: exitCode === 0 ? "" : stderr.slice(-2000),
				// The slow git ran: the probe watched a real child, not an empty set.
				started: typeof report?.pid === "number",
				// Control: the liveness check sees that child running before the dispose.
				runningBeforeDispose: report?.runningBeforeDispose,
				endedWithinBound: typeof report?.goneAfterMs === "number",
				leftRunning: recorded().filter(running),
			}).toEqual({
				exitCode: 0,
				stderr: "",
				started: true,
				runningBeforeDispose: true,
				endedWithinBound: true,
				leftRunning: [],
			});
		} finally {
			if (probe.exitCode === null && probe.signalCode === null) probe.kill("SIGKILL");
			for (const pid of recorded()) if (running(pid)) process.kill(pid, "SIGKILL");
		}
	}, 90_000);
});
