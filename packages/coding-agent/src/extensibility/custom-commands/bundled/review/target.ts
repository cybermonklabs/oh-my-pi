import * as path from "node:path";
import type { VcsSkippedPath } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { parseReviewDiffSnapshot, type ReviewDiffSnapshot } from "./diff";

export type LocalReviewKind = "base-branch" | "uncommitted" | "commit";

/** One frozen diff: the annotation view and the reviewer prompt both read this snapshot. */
export interface ResolvedReviewTarget {
	/** `patch` is a caller-supplied diff (annotations API); `pr` (a PR/MR) never maps to the local checkout. */
	kind: LocalReviewKind | "pr" | "patch";
	mode: string;
	rawDiff: string;
	snapshot: ReviewDiffSnapshot;
	emptyMessage: string;
	filteredMessage?: string;
	diffInstruction?: string;
	contextInstruction?: string;
	/** Base URL for per-file slices of the original, unfiltered PR/MR diff. */
	prDiffUrl?: string;
	/** Leading `?at=<generation>` when `prDiffUrl` is pinned, otherwise empty. */
	prDiffQuery?: string;
	/** Checkout root of a local review run outside the session cwd; diff paths are relative to it. */
	repository?: string;
	/** One note naming the paths a jj snapshot left out of the diff, with each reason. */
	skippedNote?: string;
}

export interface ReviewTargetUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

export const LOCAL_REVIEW_CHOICES: ReadonlyArray<{ label: string; kind: LocalReviewKind }> = [
	{ label: "1. Review against a base branch (PR Style)", kind: "base-branch" },
	{ label: "2. Review uncommitted changes", kind: "uncommitted" },
	{ label: "3. Review a specific commit", kind: "commit" },
];

const GIT_UNCOMMITTED_DIFF_INSTRUCTION =
	"MUST run both `git diff -- <path>` and `git diff --cached -- <path>` for assigned files";
const JJ_UNCOMMITTED_DIFF_INSTRUCTION = "MUST run `jj --ignore-working-copy diff --git -- <path>` for assigned files";

export function createResolvedReviewTarget(
	kind: ResolvedReviewTarget["kind"],
	mode: string,
	rawDiff: string,
	emptyMessage: string,
	options: Pick<
		ResolvedReviewTarget,
		"filteredMessage" | "diffInstruction" | "contextInstruction" | "prDiffUrl" | "prDiffQuery" | "skippedNote"
	> = {},
): ResolvedReviewTarget {
	return {
		kind,
		mode,
		rawDiff,
		snapshot: parseReviewDiffSnapshot(rawDiff),
		emptyMessage,
		...options,
	};
}

/** Why the target cannot be reviewed, with the note on any path a jj snapshot left out; `undefined` when it can. */
export function getReviewTargetIssue(target: ResolvedReviewTarget): string | undefined {
	let issue: string | undefined;
	if (!target.rawDiff.trim()) issue = target.emptyMessage;
	else if (target.snapshot.files.length === 0) {
		issue = target.filteredMessage ?? "No reviewable files (all changes filtered out)";
	}
	return issue && target.skippedNote ? `${issue}. ${target.skippedNote}` : issue;
}

/** Checkout root for a review whose cwd differs from the session cwd; `undefined` when they match. */
export function reviewRepository(reviewCwd: string, sessionCwd: string): string | undefined {
	if (path.resolve(reviewCwd) === path.resolve(sessionCwd)) return undefined;
	return vcs.repo(reviewCwd)?.root() ?? reviewCwd;
}

function skipReason(skipped: VcsSkippedPath): string {
	switch (skipped.reason) {
		case "notUtf8":
			return "its name is not UTF-8";
		case "tooLarge":
			return `a new file of ${skipped.size} bytes, over the ${skipped.limit}-byte limit for new files`;
		case "notAutoTracked":
			return "jj's snapshot.auto-track does not match it";
		default:
			return skipped.reason;
	}
}

/** One note naming each path a jj snapshot left out of the diff and why; `undefined` when it left none out. */
export function describeSkippedPaths(skipped: readonly VcsSkippedPath[]): string | undefined {
	if (skipped.length === 0) return undefined;
	const paths = skipped.map(entry => `\`${entry.path}\` (${skipReason(entry)})`).join(", ");
	const [these, them] = skipped.length === 1 ? ["this path", "it"] : ["these paths", "them"];
	return `jj left ${these} out of the working-copy commit, so the diff does not show ${them}: ${paths}.`;
}

/** Read staged + unstaged (or jj working-copy) changes; throws when no repository is available. */
export async function readUncommittedReviewTarget(cwd: string): Promise<ResolvedReviewTarget> {
	const repository = vcs.require(cwd);
	const { text: diffText, skipped } = await repository.uncommittedDiff([]);
	const isJj = repository.kind() === "jj";
	return createResolvedReviewTarget(
		"uncommitted",
		isJj ? "Reviewing JJ working-copy changes" : "Reviewing uncommitted changes (staged + unstaged)",
		diffText,
		isJj || !diffText.trim() ? "No uncommitted changes found" : "No diff content found",
		{
			diffInstruction: isJj ? JJ_UNCOMMITTED_DIFF_INSTRUCTION : GIT_UNCOMMITTED_DIFF_INSTRUCTION,
			skippedNote: describeSkippedPaths(skipped),
		},
	);
}

/**
 * The review is a command the user waits on: its git reads get the command deadline. Under the render deadline
 * a slow read would list no branch, or compare against `HEAD` instead of the current branch.
 */
function commandGit(cwd: string) {
	return vcs.requireGit(cwd, { commandDeadline: true });
}

async function listGitBranches(cwd: string): Promise<string[]> {
	try {
		return await commandGit(cwd).listBranches(true);
	} catch {
		return [];
	}
}

async function currentGitBranch(cwd: string): Promise<string> {
	try {
		return (await vcs.git(cwd, { commandDeadline: true })?.currentBranch()) ?? "HEAD";
	} catch {
		return "HEAD";
	}
}

async function recentCommits(cwd: string, count: number): Promise<string[]> {
	try {
		return await vcs.require(cwd).logOnelines(count);
	} catch {
		return [];
	}
}

export async function resolveLocalReviewTarget(
	kind: LocalReviewKind,
	cwd: string,
	ui: ReviewTargetUI,
): Promise<ResolvedReviewTarget | undefined> {
	switch (kind) {
		case "base-branch": {
			const branches = await listGitBranches(cwd);
			if (branches.length === 0) {
				ui.notify("No git branches found", "error");
				return undefined;
			}
			const baseBranch = await ui.select("Select base branch to compare against", branches);
			if (!baseBranch) return undefined;
			const currentBranch = await currentGitBranch(cwd);
			let diffText: string;
			try {
				const repository = commandGit(cwd);
				// PR-style review compares the merge base against the current
				// branch (`base...head`), so base-only commits are excluded.
				const mergeBase = await repository.mergeBase(baseBranch, currentBranch);
				if (!mergeBase) {
					// No common ancestor: `git diff base...head` aborts here
					// rather than comparing unrelated trees tip-to-tip.
					ui.notify(`No common history between ${baseBranch} and ${currentBranch}`, "error");
					return undefined;
				}
				diffText = await repository.diffText({ base: mergeBase, head: currentBranch });
			} catch (error) {
				ui.notify(`Failed to get diff: ${errorMessage(error)}`, "error");
				return undefined;
			}
			return createResolvedReviewTarget(
				"base-branch",
				`Reviewing changes between \`${baseBranch}\` and \`${currentBranch}\` (PR-style)`,
				diffText,
				`No changes between ${baseBranch} and ${currentBranch}`,
			);
		}
		case "uncommitted":
			try {
				return await readUncommittedReviewTarget(cwd);
			} catch (error) {
				ui.notify(`Failed to get diff: ${errorMessage(error)}`, "error");
				return undefined;
			}
		case "commit": {
			const commits = await recentCommits(cwd, 20);
			if (commits.length === 0) {
				ui.notify("No commits found", "error");
				return undefined;
			}
			const selectedCommit = await ui.select("Select commit to review", commits);
			if (!selectedCommit) return undefined;
			const hash = selectedCommit.split(" ")[0];
			let diffText: string;
			try {
				diffText = (await commandGit(cwd).showCommit(hash)).data.toString("utf8");
			} catch (error) {
				ui.notify(`Failed to get commit: ${errorMessage(error)}`, "error");
				return undefined;
			}
			return createResolvedReviewTarget(
				"commit",
				`Reviewing commit \`${hash}\``,
				diffText,
				"Commit has no diff content",
				{
					filteredMessage: "No reviewable files in commit (all changes filtered out)",
				},
			);
		}
	}
}
