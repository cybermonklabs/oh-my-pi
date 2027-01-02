/**
 * Reusable isolation lifecycle for subagent execution.
 *
 * Both `TaskTool` and the eval `agent()` bridge spawn subagents that can run
 * inside a copy-on-write worktree, capture their changes, and (optionally)
 * apply those changes back to the parent repo. The orchestration is identical
 * for both callers; this module hosts the shared lifecycle so eval `agent()`
 * does not need to round-trip through `TaskTool.#runSpawn`.
 *
 * Shape:
 *   1. {@link prepareIsolationContext} — resolve the git root.
 *   2. {@link runIsolatedSubprocess}    — start worktree, capture its
 *                                        baseline, run, capture changes, and
 *                                        transfer cleanup ownership.
 *   3. {@link mergeIsolatedChanges}     — apply captured changes back to the
 *                                        parent repo (skip when the caller
 *                                        opted out).
 *
 * Step 1 happens once per top-level call; steps 2 and 3 are per-spawn.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { errorText, logger, postmortem, prompt } from "@oh-my-pi/pi-utils";
import isolationErrorTemplate from "../prompts/tools/isolation-error.md" with { type: "text" };
import isolationSummaryTemplate from "../prompts/tools/isolation-summary.md" with { type: "text" };
import { AgentIdOwnedError, AgentLifecycleManager, freeAgentIdForSpawn } from "../registry/agent-lifecycle";
import { AgentRegistry } from "../registry/agent-registry";
import { readSnapshot } from "../commit/selective/journal";
import type { FileChangeReport, ToolSession } from "../tools";
import { generateCommitMessage } from "../utils/commit-message-generator";
import { patchSectionPaths, splitPatchSections } from "../utils/git-diff-paths";
import { trackLateCleanup } from "../utils/late-cleanup";
import { withRepoLock } from "../utils/repo-lock";
import type { ExecutorOptions } from "./executor";
import { awaitCleanupUntil, caughtText, runSubprocess, taskCleanupGraceMs } from "./executor";
import { needsNativeTeardown, releaseIsolationSlotHold, writeRetainedBackend } from "./isolation-ownership";
import type { NestedRepoPatch, SingleResult } from "./task-details";
import {
	applyNestedPatches,
	captureDeltaPatch,
	captureIsolationBaseline,
	cleanupIsolation,
	cleanupTaskBranches,
	type CommitToBranchResult,
	commitToBranch,
	type DeltaPatchResult,
	ensureIsolation,
	getRepoRoot,
	mergeTaskBranches,
	type WorktreeBaseline,
} from "./worktree";

import { cfgTaskIsolationCommits } from "./settings";

type IsoBackendKind = natives.IsoBackendKind;

/** Which isolation outcome `isolation-summary.md` should describe. */
export type IsolationSummaryKind =
	| "captured"
	| "capture-error"
	| "nested-apply-failed"
	| "not-applied"
	| "branch-merge-failed"
	| "branch-capture-failed"
	| "merge-error";

/** Context for `isolation-summary.md`; unused fields are simply absent. */
export interface IsolationSummaryContext {
	kind: IsolationSummaryKind;
	branchName?: string;
	/** Root patch path, only when it holds changes. */
	rootPatchPath?: string;
	nestedCount?: number;
	nestedPatchPaths?: string[];
	error?: string;
	conflict?: string;
}

/**
 * Render one isolation outcome as the model-facing suffix appended to a task
 * result. Always starts with a blank line so it separates from the output it
 * follows.
 */
export function renderIsolationSummary(context: IsolationSummaryContext): string {
	return `\n\n${prompt.render(isolationSummaryTemplate, { ...context })}`;
}

/**
 * Record artifact locations for `agent://` and mark the result as an isolated run. A result with none records
 * nothing: a launch refused for an id another agent holds wrote none, and the record under the id is that agent's.
 * Always returns the result: the record is optional (on a worker, a call to main that can fail), so a failed one is
 * logged and cannot turn a capture that succeeded into a capture failure.
 */
function rememberAgentArtifacts(result: SingleResult): SingleResult {
	const { outputPath, patchPath, branchName, nestedPatchPaths } = result;
	if ([outputPath, patchPath, branchName, nestedPatchPaths].some(location => location !== undefined)) {
		try {
			AgentRegistry.global().setHistory(result.id, { outputPath, patchPath, branchName, nestedPatchPaths });
		} catch (error) {
			logger.warn("Isolated subagent's artifact record failed", { agentId: result.id, error: errorText(error) });
		}
	}
	return { ...result, isolated: true };
}

/**
 * Decide the fate of a half-built task branch after apply-back threw.
 *
 * Returns the branch name when it carries at least one commit past `baseSha`
 * — the caller must keep it, because the isolation worktree that also held
 * those objects is about to be torn down. Returns `undefined` after deleting
 * a branch that is absent, empty, or still pinned at the baseline, preserving
 * the original stale-branch cleanup for the cases where nothing is at stake.
 *
 * `revList.range` throws when the branch does not exist, which is the common
 * "commitToBranch failed before it created anything" path; that is treated as
 * "nothing to rescue" only after confirming the ref is absent. Other probe
 * failures preserve the branch because deleting it could lose the only reachable
 * copy of the agent's commits.
 */
async function rescueTaskBranch(repoRoot: string, branchName: string, baseSha: string): Promise<string | undefined> {
	const repo = vcs.git(repoRoot);
	try {
		const carriedCommits = (await vcs.requireGit(repoRoot).revListRange(baseSha, branchName)).length;
		if (carriedCommits > 0) return branchName;
	} catch {
		try {
			if (await repo?.refExists(`refs/heads/${branchName}`)) return branchName;
		} catch {
			// An inconclusive recovery probe must never risk deleting the only ref.
			return branchName;
		}
	}
	try {
		await repo?.deleteBranch(branchName, true);
	} catch {
		// Best-effort cleanup matches the old façade's tryDelete semantics.
	}
	return undefined;
}

/** Resolved repo shared by every isolated spawn in a single call. */
export interface IsolationContext {
	repoRoot: string;
}

/**
 * Resolve the git repo root isolated spawns are copied from and merged back
 * into. Throws when the cwd is not inside a git repository; callers surface
 * the error as a task-tool failure. Each spawn captures its own baseline from
 * its isolation copy (see {@link captureIsolationBaseline}).
 */
export async function prepareIsolationContext(cwd: string): Promise<IsolationContext> {
	return { repoRoot: await getRepoRoot(cwd) };
}

/** Fingerprint of a captured delta, used to skip re-committing an unchanged workspace on release. */
function deltaFingerprint(rootPatch: string, nestedPatches: readonly NestedRepoPatch[]): bigint | number {
	let key = rootPatch;
	for (const { relativePath, patch } of nestedPatches) key += `\0${relativePath}\0${patch}`;
	return Bun.hash(key);
}

/** Generate a commit message for `diff`; `null` ⇒ fall back to the generic message. */
export type CommitMessageCallback = (diff: string) => Promise<string | null>;

/** Build a commit-message callback for branch/nested commits; `undefined` ⇒ fall back to generic message. */
export type BuildCommitMessage = () => undefined | CommitMessageCallback;

/**
 * Construct the commit-message factory used by isolation branch commits and
 * nested-repo patch commits. Returns a closure that, each time it's called,
 * either yields an AI-backed `(diff) => Promise<string|null>` callback (when
 * `task.isolation.commits === "ai"` and a model registry is available) or
 * `undefined` so the caller falls back to a generic commit message.
 *
 * Centralized so `TaskTool` and the eval `agent()` bridge share one wiring;
 * a drift here previously meant the two callers built subtly different
 * generators for the same setting.
 */
export function makeIsolationCommitMessage(session: ToolSession): BuildCommitMessage {
	return () => {
		const style = cfgTaskIsolationCommits.get(session.settings);
		if (style !== "ai" || !session.modelRegistry) return undefined;
		const registry = session.modelRegistry;
		const settings = session.settings;
		const sessionId = session.getSessionId?.() ?? undefined;
		return async (diff: string) =>
			generateCommitMessage(
				diff,
				registry,
				settings,
				sessionId,
				session.getActiveModel?.()?.provider,
				session.sessionManager,
			);
	};
}

/**
 * The commit-message callback `build` gives, or `undefined` for the caller's fallback message. The factory reads
 * settings and the session id, each a sync call to main on a worker: a throw is logged, and the commit goes on with
 * its fallback message, so the message never decides whether the run's changes are committed.
 */
export function commitMessageCallback(build: BuildCommitMessage | undefined): CommitMessageCallback | undefined {
	try {
		return build?.();
	} catch (error) {
		logger.warn("Isolation commit message setup failed; the fallback message is used", { error: errorText(error) });
		return undefined;
	}
}

export interface IsolatedRunOptions {
	/**
	 * Base run options handed to the subagent subprocess. This helper sets
	 * `worktree`, clears prepared/path extension preloads and custom-tool paths
	 * (isolated runs re-discover inside the worktree), and forwards everything
	 * else unchanged.
	 */
	baseOptions: ExecutorOptions;
	/** Context returned by {@link prepareIsolationContext}. */
	context: IsolationContext;
	/** Materialises the run's workspace: {@link nativeWorkspace} or `ovnfsWorkspace` (`./ovnfs`). */
	openWorkspace: OpenWorkspace;
	/** Stable id used as the isolation worktree namespace and as the branch suffix. */
	agentId: string;
	/** Merge mode driving how changes are captured ("branch" commits, "patch" diffs). */
	mergeMode: "patch" | "branch";
	/** Output dir for `${agentId}.patch` artifacts (patch mode and branch-mode commit failures). */
	artifactsDir: string;
	/** Human description carried onto the branch commit (branch mode). */
	description?: string;
	/** Build a commit-message callback (`task.isolation.commits === "ai"`). */
	buildCommitMessage?: BuildCommitMessage;
	/**
	 * Construct a `SingleResult` when isolation setup throws — the caller has
	 * the full metadata (index, agent, assignment, modelOverride) needed to
	 * build a result shape consistent with their non-isolated path.
	 */
	buildFailureResult: (err: unknown) => SingleResult;
	/** Observe the real child result before post-run isolation work. */
	onSubprocessResult?: (result: SingleResult) => void;
	/**
	 * Told when a release captures work the run's result does not hold (written after the run-end capture, or by a
	 * kept-alive agent after the run), before it commits that work. The patch files it names are the only copy of a
	 * nested repository's part of that work, so a caller that would remove the directory holding them keeps it. A throw
	 * or a rejected promise is logged.
	 */
	onReleaseCapture?: (capture: ReleaseCapture) => unknown;
}

/** What a release captured beside the run's result: see {@link IsolatedRunOptions.onReleaseCapture}. */
export interface ReleaseCapture {
	patchPath: string;
	nestedPatchPaths: string[];
}

/**
 * Write each nested-repo patch to `${artifactsDir}/${agentId}.nested-<n>-<path>.patch`
 * and return the paths. Throws on the first write failure: the caller must
 * then keep the isolation workspace alive, because it is the only other copy.
 * Every attempted destination is removed best-effort on failure — including
 * the in-progress file, which `Bun.write` may have created or truncated
 * before rejecting — so a half-written set cannot be mistaken for the
 * complete capture by the persisted-agent scanner.
 */
export async function persistNestedPatches(
	artifactsDir: string,
	agentId: string,
	nestedPatches: readonly NestedRepoPatch[],
): Promise<string[]> {
	const saved: string[] = [];
	try {
		for (const [index, nestedPatch] of nestedPatches.entries()) {
			const destination = path.join(
				artifactsDir,
				`${agentId}.nested-${index}-${nestedPatch.relativePath.replace(/[^a-zA-Z0-9._-]/g, "_") || "root"}.patch`,
			);
			// Track before writing: a mid-write failure (ENOSPC, quota) can
			// leave a truncated file behind, and `force: true` makes removing
			// a never-created path a no-op.
			saved.push(destination);
			await Bun.write(destination, nestedPatch.patch);
		}
	} catch (error) {
		await Promise.all(saved.map(file => fs.rm(file, { force: true }).catch(() => undefined)));
		throw error;
	}
	return saved;
}

interface IsolationPatchArtifacts {
	patchPath: string;
	hasRootChanges: boolean;
	nestedPatches: NestedRepoPatch[];
	nestedPatchPaths: string[];
}

interface IsolationPatchCapture {
	artifacts: IsolationPatchArtifacts;
	/** The delta written. */
	delta: DeltaPatchResult;
	/** {@link deltaFingerprint} of the written delta. */
	fingerprint: bigint | number;
}

/**
 * Capture the isolation delta and write every part of it to disk — the root
 * patch and one file per nested repo — before the caller tears the workspace
 * down. Throws when any write fails so nothing captured is ever the only copy.
 */
async function writeIsolationPatch(
	changes: RunChanges,
	artifactsDir: string,
	agentId: string,
): Promise<IsolationPatchCapture> {
	return persistIsolationDelta(await changes.delta(), artifactsDir, agentId);
}

/** Write every part of a captured `delta` to disk, as {@link writeIsolationPatch} does. */
async function persistIsolationDelta(
	delta: DeltaPatchResult,
	artifactsDir: string,
	agentId: string,
): Promise<IsolationPatchCapture> {
	const patchPath = path.join(artifactsDir, `${agentId}.patch`);
	await Bun.write(patchPath, delta.rootPatch);
	const nestedPatchPaths = await persistNestedPatches(artifactsDir, agentId, delta.nestedPatches);
	return {
		artifacts: {
			patchPath,
			hasRootChanges: delta.rootPatch.trim().length > 0,
			nestedPatches: delta.nestedPatches,
			nestedPatchPaths,
		},
		delta,
		fingerprint: deltaFingerprint(delta.rootPatch, delta.nestedPatches),
	};
}

/** How an isolated run's changes are read: relative to the state its workspace opened in. */
interface RunChanges {
	/** Every change since the workspace opened. */
	delta(): Promise<DeltaPatchResult>;
	/** The baseline the workspace opened in, for branch commits. */
	baseline(): Promise<WorktreeBaseline>;
}

/**
 * Read `workspace`'s changes. A workspace that keeps its own starting state
 * ({@link IsolationWorkspace.start}) needs nothing taken now; any other gets
 * its baseline captured before the run begins.
 */
async function trackChanges(workspace: IsolationWorkspace, repoRoot: string): Promise<RunChanges> {
	const start = workspace.start;
	if (!start) {
		const baseline = await captureIsolationBaseline(workspace.dir, repoRoot);
		return {
			delta: () => captureDeltaPatch(workspace.dir, baseline),
			baseline: async () => baseline,
		};
	}
	let pending: Promise<WorktreeBaseline> | undefined;
	const baseline = (): Promise<WorktreeBaseline> => {
		const read =
			pending ??
			start.baseline().catch((err: unknown) => {
				pending = undefined;
				throw err;
			});
		pending = read;
		return read;
	};
	return {
		delta: async () => {
			const rootPatch = await start.rootPatch();
			if (rootPatch !== undefined) return { rootPatch, nestedPatches: [] };
			return captureDeltaPatch(workspace.dir, await baseline());
		},
		baseline,
	};
}

/**
 * Move a retained isolation workspace out of its deterministic
 * (`repoRoot` + agent id) slot into a globally unique sibling, so a later
 * isolated run with the same id reclaims nothing of it: `ensureIsolation`
 * reclaims (removes) what a run that no longer holds the slot left in its
 * deterministic base dir. The owner marker, `m` mount, and backend sidecar move along,
 * so `omp worktree clear` still classifies and reclaims the workspace with
 * native teardown. Backends needing it (mounts, Btrfs subvolumes) record the
 * sidecar BEFORE the move so it travels atomically — a crash between rename
 * and a later write would leave a mounted workspace with a dead owner and
 * no metadata, and cleanup would traverse the live mount.
 */
export interface RetainedWorkspace {
	/** Workspace path to report (unique sibling on success, original dir when the move fails). */
	dir: string;
	/**
	 * False when cleanup metadata is missing that `clear` would need: the
	 * sidecar could not be written (plausible under the same disk pressure
	 * that forced retention). The error must then say the mount needs a
	 * manual unmount instead of advertising plain `worktree clear`.
	 */
	sidecarOk: boolean;
}

export async function retainIsolationWorkspace(
	isolationDir: string,
	backend?: natives.IsoBackendKind,
): Promise<RetainedWorkspace> {
	const baseDir = path.dirname(isolationDir);
	const needsSidecar = backend !== undefined && needsNativeTeardown(backend);
	let sidecarOk = !needsSidecar;
	if (needsSidecar && backend !== undefined) {
		try {
			await writeRetainedBackend(baseDir, backend);
			sidecarOk = true;
		} catch {
			sidecarOk = false;
		}
	}
	const retainedBase = await vacateIsolationSlot(baseDir);
	// This run works in the retained dir now, and no longer in the slot: a later run with this id takes the slot.
	releaseIsolationSlotHold(baseDir);
	return { dir: retainedBase ? path.join(retainedBase, path.basename(isolationDir)) : isolationDir, sidecarOk };
}

/**
 * Move a task-isolation base dir out of its deterministic slot into a unique
 * sibling and return the sibling, or `undefined` when the move keeps failing
 * (the workspace then stays where it is).
 */
export async function vacateIsolationSlot(baseDir: string): Promise<string | undefined> {
	const retainedBase = `${baseDir}.retained-${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(16)}`;
	// A valid move can still fail transiently (Windows AV/indexer locks);
	// retry briefly before conceding the deterministic slot.
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await fs.rename(baseDir, retainedBase);
			return retainedBase;
		} catch {
			if (attempt < 2) await Bun.sleep(25);
		}
	}
	return undefined;
}

/**
 * The state a workspace opened in, kept by the workspace itself (an ovnfs
 * checkout's capture), so the runner need not take a baseline when it opens.
 */
export interface WorkspaceStart {
	/**
	 * The root repo's changes since the workspace opened, as `git diff --binary`
	 * writes them; `undefined` when only git can tell (they are then diffed
	 * against {@link baseline}).
	 */
	rootPatch(): Promise<string | undefined>;
	/** The baseline the workspace opened in, read from a copy of that state; for branch commits. */
	baseline(): Promise<WorktreeBaseline>;
}

/**
 * The checkout an isolated run works in, from materialisation to teardown:
 * a native copy or mount ({@link nativeWorkspace}) or an ovnfs checkout
 * (`ovnfsWorkspace` in `./ovnfs`). Capture and merge only see {@link dir}.
 */
export interface IsolationWorkspace {
	/** The checkout the subagent runs in. */
	readonly dir: string;
	/** Set when the workspace keeps the state it opened in; then no baseline is taken at start. */
	readonly start?: WorkspaceStart;
	/** Keep the workspace past the run (its changes could not be captured) and say where it stays. */
	retain(): Promise<RetainedWorkspace>;
	/** Tear the workspace down. */
	cleanup(): Promise<void>;
}

/**
 * Opens the workspace of one isolated run in `repoRoot` for agent `agentId`; `signal`, the run's, stops a wait to open
 * it.
 */
export type OpenWorkspace = (repoRoot: string, agentId: string, signal?: AbortSignal) => Promise<IsolationWorkspace>;

/** Workspaces materialised by the natives PAL, `backend` a hint (`undefined` ⇒ the resolver picks). */
export function nativeWorkspace(backend: IsoBackendKind | undefined): OpenWorkspace {
	return async (repoRoot, agentId, signal) => {
		const handle = await ensureIsolation(repoRoot, agentId, backend, signal);
		return {
			dir: handle.mergedDir,
			retain: () => retainIsolationWorkspace(handle.mergedDir, handle.backend),
			cleanup: () => cleanupIsolation(handle),
		};
	};
}
/** Context for `isolation-error.md`: the `result.error` text for a run whose changes could not be captured or landed. */
interface IsolationErrorContext {
	kind: "merge-failed" | "patch-capture-failed" | "nested-capture-failed";
	message: string;
	captureError?: string;
	rescueBranch?: string;
	/** Set when the workspace was kept because its changes could not be written out. */
	retainedDir?: string;
	/**
	 * Set when the retained mount's unmount metadata is missing: cleanup
	 * cannot unmount before removal, so the message must direct a manual
	 * unmount instead of advertising plain `worktree clear`.
	 */
	sidecarMissing?: boolean;
}

function renderIsolationError(context: IsolationErrorContext): string {
	return prompt.render(isolationErrorTemplate, { ...context });
}

/**
 * Run a subagent inside an isolation worktree and capture its changes.
 *
 * Branch mode: on success, commits the diff onto `omp/task/${agentId}` and
 * returns `branchName` + `nestedPatches` (+ `nestedPatchPaths`). On commit
 * failure the still-live isolation diff is written to
 * `${artifactsDir}/${agentId}.patch`, the task branch is kept when it already
 * carries commits (deleted otherwise), and `result.error` carries the
 * merge-failure message plus recovery hint.
 *
 * Patch mode: on success, writes `${artifactsDir}/${agentId}.patch` plus one
 * `${agentId}.nested-<n>-<path>.patch` per nested repo and returns
 * `patchPath` + `nestedPatches` + `nestedPatchPaths`. The release of a
 * kept-alive agent whose work changed after such a run writes its delta
 * beside them, under the `${agentId}.release` stem, and never over them.
 *
 * Failure paths preserve the underlying `SingleResult` whenever possible so
 * the caller can still surface the subagent's output; only isolation setup
 * itself routes through {@link IsolatedRunOptions.buildFailureResult}, and so
 * does a launch for an id another agent holds, refused before its workspace
 * opens so the holder's workspace, patches, branch and record stay as they were.
 *
 * Kept-alive runs retain the isolation handle through idle/parked lifecycle
 * transitions, then capture final changes and clean up on release. A run's
 * end that finds no release asked for and no adoption leaves the worktree to
 * the hook of a release of the agent (which can reach a run on a worker only
 * after its end) until no release is left in flight; it then takes the
 * cleanup over, unless the hook came, and a hook called after that captures
 * nothing. A release still in flight goes on after the result, and the caller's
 * deferred cleanup waits for it. One-shot and failed startup paths clean up in
 * `finally`. If captured changes cannot be written to disk, the workspace is
 * retained under a unique `.retained-*` sibling and its path is named in the
 * resulting error.
 */
export async function runIsolatedSubprocess(opts: IsolatedRunOptions): Promise<SingleResult> {
	let changes: RunChanges | undefined;
	/** Fingerprint of the delta already handed to the caller at run end; release only re-captures on change. */
	let handedOff: bigint | number | undefined;
	/**
	 * Whether the run's end wrote patch files for the caller, which may apply them after the run, even long after
	 * (`<id>.patch` and the nested-repo patches of a patch-mode run or of a branch-mode run whose commit failed, the
	 * nested-repo patches of a branch-mode run). A release leaves them as they are.
	 */
	let published = false;
	/** Capture the run's delta and write all of it for the caller, which then holds it ({@link published}). */
	const handOffPatch = async (runChanges: RunChanges): Promise<IsolationPatchCapture> => {
		const capture = await writeIsolationPatch(runChanges, opts.artifactsDir, opts.agentId);
		handedOff = capture.fingerprint;
		published = true;
		return capture;
	};
	/**
	 * Whether the run's end handed the caller the task branch `omp/task/<id>`: as its result, which the caller merges
	 * and then deletes, or in its error, as the branch to recover from. A release commits beside it, never over it.
	 */
	let heldBranch = false;
	let workspace: IsolationWorkspace | undefined;
	let deferredCleanup: Promise<void> | undefined;
	let retainWorkspace = false;
	let baseReleasePromise: Promise<void> | undefined;
	let cleanupPromise: Promise<void> | undefined;
	let releasePromise: Promise<void> | undefined;
	/** The run's IRC wake hold, released only once the run-end capture is done. */
	let releaseIrcWakes: (() => void) | undefined;
	/** The launch reservation of the id this launch holds, from the registry on main. */
	let reservation: string | undefined;
	/**
	 * Set when the run-end capture is done (the `finally` below). Before that, a release of the agent (the lifecycle's
	 * hook when its session's own dispose removes it, or the executor's when it keeps no agent) only queues: capturing
	 * and removing the worktree under the run-end capture lost the result's patch. The `finally` runs it.
	 */
	let runEnded = false;
	let releaseQueued = false;
	/**
	 * The cleanup the run's end took over, having found no release asked for, started or in flight and no adoption:
	 * a release called after it captures nothing (the worktree it would read is gone or going) and waits for it.
	 */
	let runEndCleanup: Promise<void> | undefined;
	/**
	 * Set when the run-end capture did not wait for the run's deferred cleanup (it outlasted the cleanup grace), so
	 * that cleanup may write the worktree after the capture read it.
	 */
	let captureOutranCleanup = false;
	const refusal = (): SingleResult => ({
		...opts.buildFailureResult(new AgentIdOwnedError(opts.agentId)),
		isolated: true,
	});
	const releaseBase = (): Promise<void> => {
		baseReleasePromise ??= opts.baseOptions.onRelease?.() ?? Promise.resolve();
		return baseReleasePromise;
	};
	const cleanupHandle = (): Promise<void> => {
		cleanupPromise ??= (async () => {
			await releaseBase();
			if (workspace && !retainWorkspace) await workspace.cleanup();
		})();
		return cleanupPromise;
	};
	/** Tell the caller of a release capture ({@link IsolatedRunOptions.onReleaseCapture}); a failed hook is logged. */
	const noteReleaseCapture = (artifacts: IsolationPatchArtifacts): void => {
		const noticeFailed = (error: unknown): void => {
			logger.warn("Isolated subagent's release capture notice failed", {
				agentId: opts.agentId,
				error: errorText(error),
			});
		};
		try {
			const noted: unknown = opts.onReleaseCapture?.({
				patchPath: artifacts.patchPath,
				nestedPatchPaths: artifacts.nestedPatchPaths,
			});
			if (noted instanceof Promise) noted.catch(noticeFailed);
		} catch (error) {
			noticeFailed(error);
		}
	};
	const releaseIsolation = (): Promise<void> => {
		if (!runEnded) {
			// Resolve at once: the executor awaits this inside the run whose end performs it.
			releaseQueued = true;
			return Promise.resolve();
		}
		if (releasePromise) return releasePromise;
		if (runEndCleanup) return runEndCleanup;
		// Owner jobs or shutdown hooks the run left going on may still write the worktree: capture once they are done.
		releasePromise = afterDeferredCleanup(async () => {
			if (!workspace || !changes || retainWorkspace) {
				await cleanupHandle();
				return;
			}
			try {
				let capture: IsolationPatchCapture;
				try {
					const delta = await changes.delta();
					// Nothing changed since the run's end: the caller already holds that work, and a branch would only
					// duplicate it.
					if (published && deltaFingerprint(delta.rootPatch, delta.nestedPatches) === handedOff) return;
					// A changed delta goes beside the patches the caller holds, never over them.
					const stem = published ? `${opts.agentId}.release` : opts.agentId;
					capture = await persistIsolationDelta(delta, opts.artifactsDir, stem);
				} catch (captureErr) {
					retainWorkspace = true;
					const retained = await workspace.retain();
					throw new Error(
						renderIsolationError({
							kind: "patch-capture-failed",
							message: caughtText(captureErr),
							retainedDir: retained.dir,
							sidecarMissing: !retained.sidecarOk,
						}),
					);
				}
				const patchResult = capture.artifacts;
				// Work the run's result does not hold: the caller keeps the files that hold it, told before a step below
				// can fail.
				const changed = capture.fingerprint !== handedOff;
				if (changed) noteReleaseCapture(patchResult);
				// The history record is optional (on a worker it is a call to main that can fail): a failed one is
				// logged and skips neither the branch commit nor the log of the kept work.
				const recordHistory = (record: { branchName?: string }): void => {
					try {
						AgentRegistry.global().setHistory(opts.agentId, {
							patchPath: patchResult.patchPath,
							...record,
							nestedPatchPaths: patchResult.nestedPatchPaths,
						});
					} catch (error) {
						logger.warn("Isolated subagent's release history record failed", {
							agentId: opts.agentId,
							error: errorText(error),
						});
					}
				};
				recordHistory({});
				// Nothing changed since the run-end capture the caller already
				// merged or applied: a branch now would only duplicate that work.
				if (!changed) return;
				const taskId = heldBranch ? `${opts.agentId}.release` : opts.agentId;
				let branchName: string | undefined;
				let commitFailed = true;
				try {
					// The caller merges the branch the run's end handed it and then deletes it: a commit onto that
					// branch after the caller read it would go with it. Work only in nested repositories makes no
					// branch: its patch files hold it.
					const commitResult = await commitToBranch(
						workspace.dir,
						await changes.baseline(),
						taskId,
						opts.description,
						undefined,
						capture.delta,
					);
					commitFailed = false;
					branchName = commitResult?.branchName;
					recordHistory({ branchName });
				} finally {
					if (captureOutranCleanup) {
						// The work was written after the capture the result holds. A one-shot run's agent is gone by
						// now, so no record of it names this work: the log does, whether or not the commit succeeded.
						// A failed commit may have created its branch before it failed, so the log names the branch it
						// meant to write and marks it possibly partial.
						logger.warn("Isolated subagent's work written after its result is kept", {
							agentId: opts.agentId,
							patchPath: patchResult.patchPath,
							nestedPatchPaths: patchResult.nestedPatchPaths,
							branchName: commitFailed ? `omp/task/${taskId}` : branchName,
							branchMayBePartial: commitFailed,
						});
					}
				}
			} finally {
				await cleanupHandle();
			}
		});
		// Session teardown has only a short grace period. Once the session has
		// stopped, let a signal exit wait for the final capture and backend stop
		// rather than abandoning a large sandbox when that grace period expires.
		const unregister = postmortem.register(`isolation-release:${opts.agentId}`, () => releasePromise, {
			exitOnly: true,
			deadlineMs: 120_000,
			waitMessage: "Finishing isolated task cleanup",
		});
		void releasePromise.then(unregister, unregister);
		return releasePromise;
	};
	/**
	 * Run `step` once the run's deferred cleanup has settled. One that failed has stopped writing as well (its
	 * worker's link closed with it, say), so `step` runs then too, and only the failure is logged.
	 */
	const afterDeferredCleanup = (step: () => Promise<void>): Promise<void> => {
		if (!deferredCleanup) return step();
		return deferredCleanup.then(step, error => {
			logger.warn("Isolated subagent's deferred cleanup failed", { agentId: opts.agentId, error: errorText(error) });
			return step();
		});
	};
	/** The run's end takes the cleanup over ({@link runEndCleanup}), after the cleanup the run deferred. */
	const takeCleanupOver = (): Promise<void> => {
		runEndCleanup = afterDeferredCleanup(cleanupHandle);
		return runEndCleanup;
	};
	/**
	 * The cleanup the run's end takes over. After a run-end capture that did not wait for the run's deferred cleanup,
	 * it is a release: it captures what that cleanup wrote since, beside the result's patches, before the worktree goes.
	 */
	const endCleanup = (): Promise<void> => {
		if (captureOutranCleanup) return releaseIsolation();
		return releasePromise ?? takeCleanupOver();
	};
	/** Hand `completion` to the caller's cleanup hook. A hook that throws or rejects is logged; the cleanup goes on. */
	const handToCaller = (completion: Promise<void>): void => {
		const handoffFailed = (error: unknown): void => {
			logger.warn("Isolated subagent's cleanup handoff failed", { agentId: opts.agentId, error: errorText(error) });
		};
		try {
			const taken: unknown = opts.baseOptions.onCleanupDeferred?.(completion);
			if (taken instanceof Promise) taken.catch(handoffFailed);
		} catch (error) {
			handoffFailed(error);
		}
	};
	try {
		// The workspace slot is keyed by the id, and an agent holding the id owns the
		// checkout there: the id must be free before the workspace opens. The launch
		// reserves the id in main's registry, in one step with checking that no other
		// launch on any thread holds it, then asks whether the id is free while it
		// holds that reservation.
		const registry = AgentRegistry.global();
		reservation = registry.reserveLaunch(opts.agentId);
		if (reservation === undefined) return refusal();
		if (!(await freeAgentIdForSpawn(registry, opts.agentId))) return refusal();
		workspace = await opts.openWorkspace(opts.context.repoRoot, opts.agentId, opts.baseOptions.signal);
		const isolationDir = workspace.dir;
		const runChanges = await trackChanges(workspace, opts.context.repoRoot);
		changes = runChanges;
		const result = await runSubprocess({
			...opts.baseOptions,
			worktree: isolationDir,
			launchReservation: reservation,
			preloadedExtensionPaths: undefined,
			preloadedPreparedExtensions: undefined,
			preloadedCustomToolPaths: undefined,
			onCleanupDeferred: completion => {
				deferredCleanup = completion;
				handToCaller(completion);
			},
			// One-shot runs get `releaseBase` (never touches the worktree): their
			// `finalizeSubagentLifecycle` calls `onRelease` before this function's
			// post-run capture, so the handle must survive until the `finally`
			// below cleans it up. Only kept-alive runs hand full capture+cleanup
			// (`releaseIsolation`) to the agent lifecycle.
			onRelease: opts.baseOptions.keepAlive === false ? releaseBase : releaseIsolation,
			deferIrcWakeRelease: release => {
				releaseIrcWakes = release;
			},
		});
		// An observer of the result: its throw, or the rejection of a promise it returns, is logged and cannot replace
		// the result.
		const observerFailed = (error: unknown): void => {
			logger.warn("Isolated subagent's result observer failed", { agentId: opts.agentId, error: errorText(error) });
		};
		try {
			const observed: unknown = opts.onSubprocessResult?.(result);
			if (observed instanceof Promise) observed.catch(observerFailed);
		} catch (error) {
			observerFailed(error);
		}
		// A successful result is captured once deferred owner jobs and shutdown hooks stop writing the worktree, but
		// waits for them only for the run's cleanup grace: past it, the capture reads what is there, and the cleanup
		// goes on after the result (the workspace's removal and the id's reservation still wait for it, and the run
		// end's removal first captures what it wrote since: see endCleanup). A deferred cleanup that failed has stopped
		// writing as well. Failed runs skip capture, so their cleanup remains asynchronous.
		if (deferredCleanup && result.exitCode === 0) {
			const deadlineAt = Date.now() + taskCleanupGraceMs(opts.baseOptions);
			try {
				if (!(await awaitCleanupUntil(deferredCleanup, deadlineAt, () => {}))) {
					captureOutranCleanup = true;
					logger.warn("Isolated subagent's deferred cleanup outlasted the cleanup grace; capturing without it", {
						agentId: opts.agentId,
					});
				}
			} catch (error) {
				logger.warn("Isolated subagent's deferred cleanup failed", {
					agentId: opts.agentId,
					error: errorText(error),
				});
			}
		}
		if (opts.mergeMode === "branch" && result.exitCode === 0) {
			let commitResult: CommitToBranchResult | null;
			let baseline: WorktreeBaseline | undefined;
			try {
				baseline = await runChanges.baseline();
				commitResult = await commitToBranch(
					isolationDir,
					baseline,
					opts.agentId,
					opts.description,
					commitMessageCallback(opts.buildCommitMessage),
					await runChanges.delta(),
				);
			} catch (mergeErr) {
				// Agent succeeded but the branch commit failed. `commitToBranch`
				// is not atomic: the clean-baseline path fetches the agent's
				// commits into the parent ODB and creates `omp/task/<id>` before
				// it commits the leftover working-tree delta, so a throw from
				// that trailing step leaves behind a branch that already holds
				// every commit the agent made. The isolation worktree — the only
				// other copy of those objects — is destroyed by the `finally`
				// below, so deleting the branch unconditionally turned a
				// recoverable merge conflict into permanent loss of committed
				// work (#8868). Delete only when nothing is at stake. Without a
				// baseline no branch was started.
				const branchName = `omp/task/${opts.agentId}`;
				const rescueBranch = baseline
					? await rescueTaskBranch(opts.context.repoRoot, branchName, baseline.root.headCommit)
					: undefined;
				heldBranch = rescueBranch !== undefined;
				const msg = caughtText(mergeErr);
				try {
					const capture = await handOffPatch(runChanges);
					return rememberAgentArtifacts({
						...result,
						...capture.artifacts,
						error: renderIsolationError({ kind: "merge-failed", message: msg, rescueBranch }),
					});
				} catch (patchErr) {
					retainWorkspace = true;
					const retained = await workspace.retain();
					return rememberAgentArtifacts({
						...result,
						error: renderIsolationError({
							kind: "merge-failed",
							message: msg,
							captureError: caughtText(patchErr),
							rescueBranch,
							retainedDir: retained.dir,
							sidecarMissing: !retained.sidecarOk,
						}),
					});
				}
			}
			handedOff = deltaFingerprint(commitResult?.rootPatch ?? "", commitResult?.nestedPatches ?? []);
			heldBranch = commitResult?.branchName !== undefined;
			// The branch holds the root-repo work, but nested-repo patches exist
			// only in memory until written; the workspace goes away in `finally`.
			try {
				const nestedPatchPaths = await persistNestedPatches(
					opts.artifactsDir,
					opts.agentId,
					commitResult?.nestedPatches ?? [],
				);
				published = nestedPatchPaths.length > 0;
				return rememberAgentArtifacts({
					...result,
					branchName: commitResult?.branchName,
					branchBaseSha: commitResult?.baseSha,
					nestedPatches: commitResult?.nestedPatches,
					nestedPatchPaths,
				});
			} catch (persistErr) {
				retainWorkspace = true;
				const retained = await workspace.retain();
				return rememberAgentArtifacts({
					...result,
					branchName: commitResult?.branchName,
					branchBaseSha: commitResult?.baseSha,
					nestedPatches: commitResult?.nestedPatches,
					error: renderIsolationError({
						kind: "nested-capture-failed",
						message: caughtText(persistErr),
						retainedDir: retained.dir,
						sidecarMissing: !retained.sidecarOk,
					}),
				});
			}
		}
		if (result.exitCode === 0) {
			try {
				const capture = await handOffPatch(runChanges);
				return rememberAgentArtifacts({ ...result, ...capture.artifacts });
			} catch (patchErr) {
				retainWorkspace = true;
				const retained = await workspace.retain();
				return rememberAgentArtifacts({
					...result,
					error: renderIsolationError({
						kind: "patch-capture-failed",
						message: caughtText(patchErr),
						retainedDir: retained.dir,
						sidecarMissing: !retained.sidecarOk,
					}),
				});
			}
		}
		return rememberAgentArtifacts(result);
	} catch (err) {
		// The run's signal also stops the wait to open the workspace (another start holds the repository's start lock):
		// the run was cancelled before it started, and ends as `runSubprocess` ends a run whose signal is aborted at its
		// start, not as a failure.
		if (workspace === undefined && opts.baseOptions.signal?.aborted) {
			const cancelled = "Cancelled before start";
			return rememberAgentArtifacts({
				...opts.buildFailureResult(err),
				stderr: cancelled,
				error: cancelled,
				aborted: true,
				abortReason: cancelled,
			});
		}
		return rememberAgentArtifacts(opts.buildFailureResult(err));
	} finally {
		// Nothing below may replace the result above: each step that fails is logged, and the steps after it still run.
		// A cleanup the result waits for is waited for only for the run's cleanup grace, then goes on after the result.
		const cleanupDeadlineAt = Date.now() + taskCleanupGraceMs(opts.baseOptions);
		/** The workspace cleanup this `finally` hands on past the run's deferred executor cleanup. */
		let lateCleanup: Promise<void> | undefined;
		/**
		 * Hand `cleanup` on past the result: the id's launch reservation waits for it, and so does the caller's deferred
		 * cleanup (the removal of the artifacts directory a release writes to). The caller keeps the last completion it
		 * is handed, so this one also waits for the cleanup the run deferred, which the caller was handed before. A
		 * caller's hook that throws or rejects is logged: the cleanup goes on, tracked here.
		 */
		const handOn = (cleanup: Promise<void>): void => {
			trackLateCleanup(cleanup, { agentId: opts.agentId, resource: "isolation" });
			lateCleanup = cleanup;
			handToCaller(Promise.allSettled([deferredCleanup, cleanup]).then(() => {}));
		};
		/** Wait for `cleanup` until the cleanup deadline; past it, {@link handOn} what is left of it. */
		const awaitOrHandOn = (cleanup: Promise<void>): Promise<boolean> =>
			awaitCleanupUntil(cleanup, cleanupDeadlineAt, handOn);
		try {
			runEnded = true;
			if (releaseQueued) {
				// The agent was let go during the run or its run-end capture: its release runs now, on the captured
				// worktree (a delta the caller already has commits nothing), after the run's deferred cleanup.
				const queued = releaseIsolation();
				if (deferredCleanup) handOn(queued);
				else {
					trackLateCleanup(queued, { agentId: opts.agentId, resource: "isolation" });
					await awaitOrHandOn(queued.catch(() => {}));
				}
			} else if (workspace && !retainWorkspace && !releasePromise) {
				const lifecycle = AgentLifecycleManager.global();
				if (opts.baseOptions.keepAlive === false) {
					// A one-shot run's end cleans up.
					const cleanup = endCleanup();
					if (deferredCleanup) handOn(cleanup);
					else await awaitOrHandOn(cleanup);
				} else if (lifecycle.has(opts.agentId)) {
					// An adoption holds the agent: its release captures and cleans up.
				} else {
					// No adoption holds the agent, but a release of it may be in flight, or may have refused the
					// adoption and called the hook, a call that on a worker reaches this thread only after this end.
					// `whenReleased` settles once no release is left, and on a worker its answer comes on the same
					// ordered link as, and after, every hook call main made before: then the hook's release, if one
					// came, captures and cleans up, else the run's end takes the cleanup over, which a release called
					// later only waits for. Read after the adoption (on a worker each read is a synchronous round trip
					// to main, which goes on meanwhile): a release that dropped the adoption before that read counted
					// itself in flight in the same step. One in flight goes on after the result.
					const releasing = lifecycle.isReleasing(opts.agentId);
					const cleanup = lifecycle
						.whenReleased(opts.agentId)
						.catch(error => {
							// On a worker whose link to main closed: no hook can come any more.
							logger.warn("Isolated subagent's wait for its release failed", {
								agentId: opts.agentId,
								error: errorText(error),
							});
						})
						.then(endCleanup);
					if (releasing || deferredCleanup) handOn(cleanup);
					else await awaitOrHandOn(cleanup);
				}
			}
		} catch (error) {
			logger.warn("Isolated subagent's run-end cleanup failed", { agentId: opts.agentId, error: errorText(error) });
		}
		// The worktree is captured: a held peer message may now wake a turn in it. The hold ends whatever the cleanup
		// above did, or no held message would wake a turn.
		const wakeReleaseFailed = (error: unknown): void => {
			logger.warn("Isolated subagent's wake release failed", { agentId: opts.agentId, error: errorText(error) });
		};
		try {
			const released: unknown =
				releaseIrcWakes && opts.baseOptions.deferIrcWakeRelease
					? opts.baseOptions.deferIrcWakeRelease(releaseIrcWakes)
					: releaseIrcWakes?.();
			if (released instanceof Promise) released.catch(wakeReleaseFailed);
		} catch (error) {
			wakeReleaseFailed(error);
		}
		// The id is this launch's until the workspace cleanup this `finally` hands on, and the cleanup the run
		// deferred, have settled, whether they succeed or fail: until then a second launch of the id would open
		// its workspace where that cleanup still deletes.
		const held = reservation;
		if (held !== undefined) {
			const release = (): void => {
				try {
					AgentRegistry.global().releaseLaunch(opts.agentId, held);
				} catch (error) {
					logger.warn("Isolated subagent's launch reservation release failed", {
						agentId: opts.agentId,
						error: errorText(error),
					});
				}
			};
			const pending = [lateCleanup, deferredCleanup].filter(cleanup => cleanup !== undefined);
			if (pending.length > 0) void Promise.allSettled(pending).then(release);
			else release();
		}
	}
}

export interface IsolationMergeOptions {
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
	/**
	 * Journal each file a patch-mode merge rewrites as the subagent's change
	 * (see {@link ToolSession.recordFileChange}); the subagent's own edit records
	 * name its isolated checkout, not this repository.
	 */
	recordFileChange?: (change: FileChangeReport) => void;
	/** Agent id of the session merging the result (the subagent's parent). */
	parentAgentId?: string;
}

/** Repo-relative paths a git patch touches (both sides of each `diff --git` header). */
function patchPaths(patch: string): string[] {
	const paths = new Set<string>();
	for (const section of splitPatchSections(patch)) {
		for (const file of patchSectionPaths(section)) paths.add(file);
	}
	return [...paths];
}

export interface IsolationMergeOutcome {
	/** Trailing summary appended to the subagent's result text. May be empty. */
	summary: string;
	/**
	 * Tri-state apply outcome:
	 * - `true`  — merge ran (or had nothing to apply) and left the repo clean.
	 * - `false` — merge attempted and failed; artifacts are preserved.
	 * - `null`  — caller skipped the merge phase entirely (e.g. `apply=false`).
	 */
	changesApplied: boolean | null;
	hadAnyChanges: boolean;
	/** True iff the root branch actually merged — gates nested-repo patch application. */
	mergedBranchForNestedPatches: boolean;
}

/**
 * Apply changes captured by {@link runIsolatedSubprocess} back to the parent
 * repo: patch apply (patch mode) or cherry-pick + cleanup (branch mode).
 *
 * The caller decides whether to run this at all — eval `agent()` with
 * `apply=False` skips this step and surfaces the patch artifact / branch name
 * instead.
 */
export async function mergeIsolatedChanges(opts: IsolationMergeOptions): Promise<IsolationMergeOutcome> {
	const { result, repoRoot, mergeMode } = opts;
	const repo = vcs.requireGit(repoRoot);
	try {
		if (mergeMode === "branch") {
			if (!result.branchName && result.exitCode === 0 && !result.aborted && result.error) {
				return {
					summary: renderIsolationSummary({
						kind: "branch-capture-failed",
						error: result.error,
						rootPatchPath: result.patchPath,
						nestedPatchPaths: result.nestedPatchPaths,
					}),
					changesApplied: false,
					hadAnyChanges: false,
					mergedBranchForNestedPatches: false,
				};
			}
			const canApplyNestedOnly =
				!result.branchName && result.exitCode === 0 && !result.aborted && (result.nestedPatches?.length ?? 0) > 0;
			if (!result.branchName || result.exitCode !== 0 || result.aborted) {
				return {
					summary: canApplyNestedOnly
						? "\n\nNo root changes to apply; nested repository patches captured."
						: "\n\nNo changes to apply.",
					changesApplied: true,
					hadAnyChanges: canApplyNestedOnly,
					mergedBranchForNestedPatches: canApplyNestedOnly,
				};
			}
			const mergeResult = await mergeTaskBranches(repoRoot, [
				{
					branchName: result.branchName,
					taskId: result.id,
					description: result.description,
					baseSha: result.branchBaseSha,
				},
			]);
			const mergedBranchForNestedPatches = mergeResult.merged.includes(result.branchName);
			const changesApplied = mergeResult.failed.length === 0;
			const hadAnyChanges = changesApplied && mergeResult.merged.length > 0;

			let summary: string;
			if (changesApplied) {
				summary = hadAnyChanges ? `\n\nMerged branch: ${result.branchName}` : "\n\nNo changes to apply.";
			} else {
				// The nested patches are skipped when the branch did not merge; name
				// their files so the parent can recover them alongside the branch.
				summary = renderIsolationSummary({
					kind: "branch-merge-failed",
					branchName: result.branchName,
					conflict: mergeResult.conflict,
					nestedPatchPaths: result.nestedPatchPaths,
				});
			}

			// Clean up the merged branch (keep failed ones for manual resolution)
			if (changesApplied) {
				await cleanupTaskBranches(repoRoot, [result.branchName]);
			}
			return { summary, changesApplied, hadAnyChanges, mergedBranchForNestedPatches };
		}

		// Patch mode: apply the patch from a successful run. A failed or
		// aborted run has nothing to apply and must not block the result.
		let changesApplied: boolean;
		let hadAnyChanges: boolean;
		const succeeded = result.exitCode === 0 && !result.error && !result.aborted;
		if (!succeeded) {
			changesApplied = true;
			hadAnyChanges = false;
		} else if (!result.patchPath) {
			changesApplied = false;
			hadAnyChanges = false;
		} else {
			const patchText = await Bun.file(result.patchPath).text();
			if (!patchText.trim()) {
				changesApplied = true;
				hadAnyChanges = false;
			} else {
				const normalized = patchText.endsWith("\n") ? patchText : `${patchText}\n`;
				// The file-change record is optional: a snapshot or a record that fails is logged and changes neither
				// the apply nor the outcome it reports.
				const recordFailed = (step: string, file: string, error: unknown): void => {
					logger.warn("Isolated run's file-change record failed", { step, path: file, error: errorText(error) });
				};
				const snapshot = async (file: string) => {
					try {
						return await readSnapshot(file);
					} catch (error) {
						recordFailed("snapshot", file, error);
						return undefined;
					}
				};
				const touched = opts.recordFileChange
					? await Promise.all(
							patchPaths(normalized).map(async file => {
								const absolute = path.join(repoRoot, file);
								return { absolute, before: await snapshot(absolute) };
							}),
						)
					: [];
				({ changesApplied, hadAnyChanges } = await applyRootPatch(repo, repoRoot, normalized));
				if (changesApplied && hadAnyChanges) {
					for (const { absolute, before } of touched) {
						const after = await snapshot(absolute);
						if (!before || !after || before.text === after.text) continue;
						try {
							opts.recordFileChange?.({
								path: absolute,
								tool: "task",
								before: before.text,
								after: after.text,
								agent: { agent: result.id, parent: opts.parentAgentId },
							});
						} catch (error) {
							recordFailed("record", absolute, error);
						}
					}
				}
			}
		}

		let summary: string;
		if (changesApplied) {
			summary = hadAnyChanges ? "\n\nApplied patches: yes" : "\n\nNo changes to apply.";
		} else {
			// Nested apply is skipped when the root patch did not apply; the
			// persisted nested patches are the parent's only pointer to that work.
			summary = renderIsolationSummary({
				kind: "not-applied",
				rootPatchPath: result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths,
			});
		}
		return { summary, changesApplied, hadAnyChanges, mergedBranchForNestedPatches: false };
	} catch (mergeErr) {
		return {
			summary: renderIsolationSummary({
				kind: "merge-error",
				error: caughtText(mergeErr),
				branchName: result.branchName,
				rootPatchPath: result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths,
			}),
			changesApplied: false,
			hadAnyChanges: false,
			mergedBranchForNestedPatches: false,
		};
	}
}

/**
 * Check and apply one isolated run's root patch to the parent worktree.
 *
 * Holds the per-repo lock across the checks and the apply: `git apply`
 * rewrites each touched file whole, so concurrent merge-backs touching the
 * same file would otherwise read the same preimage and the last writer would
 * silently drop the others' hunks while every caller reports success.
 */
async function applyRootPatch(
	repo: natives.VcsGitRepo,
	repoRoot: string,
	patch: string,
): Promise<{ changesApplied: boolean; hadAnyChanges: boolean }> {
	return withRepoLock(repoRoot, async () => {
		// Idempotence: declare a no-op only when the reverse patch applies AND
		// the forward patch does not. `--reverse --check` alone can theoretically
		// succeed if the file happens to carry the postimage at another location
		// via git-apply's fuzz factor; requiring the forward check to fail
		// removes that ambiguity while still catching true already-applied
		// runs. Reads only — neither call touches the worktree, unlike
		// `--3way --check`, which exits 0 even when the real apply would
		// leave conflict markers and unmerged index entries.
		const [alreadyApplied, forwardApplies] = await Promise.all([
			repo.canApplyPatch(patch, { reverse: true }).catch(() => false),
			repo.canApplyPatch(patch, {}).catch(() => false),
		]);
		if (alreadyApplied && !forwardApplies) return { changesApplied: true, hadAnyChanges: false };
		if (!forwardApplies) return { changesApplied: false, hadAnyChanges: false };
		try {
			await repo.applyPatch(patch, {});
			return { changesApplied: true, hadAnyChanges: true };
		} catch {
			return { changesApplied: false, hadAnyChanges: false };
		}
	});
}

export interface NestedPatchApplyOptions {
	/** Subagent result carrying `nestedPatches`/`exitCode`/`aborted`. */
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
	/** Parent merge outcome — patch mode skips nested apply when this is `false`. */
	changesApplied: boolean | null;
	/** Branch mode gates nested apply on whether the root branch merged. */
	mergedBranchForNestedPatches: boolean;
	/** Optional AI commit-message callback for nested commits; falls back to a generic message. */
	commitMessage?: (diff: string) => Promise<string | null>;
}

/** What {@link applyEligibleNestedPatches} did. */
export interface NestedPatchApplyOutcome {
	/** Suffix for the parent merge summary: empty, a stash-restore warning, or the failure naming the kept patches. */
	summary: string;
	/**
	 * True only when the nested apply threw: that work did not land, and its saved patch files are the only copy. A
	 * stash-restore warning comes after the nested commit landed, so it is not a failure.
	 */
	failed: boolean;
}

/**
 * Apply nested-repo patches after the parent merge phase. Centralizes the
 * three-way gate (exitCode/aborted, patch-mode failed parent, branch-mode
 * branch-merged) and the failure handling so `TaskTool` and the eval
 * `agent()` bridge use one implementation.
 *
 * Returns the summary suffix to append to the parent merge summary and whether
 * the apply failed. The caller reports a failed apply as changes not applied.
 */
export async function applyEligibleNestedPatches(opts: NestedPatchApplyOptions): Promise<NestedPatchApplyOutcome> {
	const { result, repoRoot, mergeMode, changesApplied, mergedBranchForNestedPatches, commitMessage } = opts;
	const skipped: NestedPatchApplyOutcome = { summary: "", failed: false };
	if (mergeMode === "patch" && changesApplied === false) return skipped;
	const nestedPatches = result.nestedPatches ?? [];
	const eligible =
		nestedPatches.length > 0 &&
		result.exitCode === 0 &&
		!result.aborted &&
		(mergeMode !== "branch" || mergedBranchForNestedPatches);
	if (!eligible) return skipped;
	try {
		const warnings = await applyNestedPatches(repoRoot, nestedPatches, commitMessage);
		if (warnings.length === 0) return skipped;
		return { summary: `\n\n<system-notification>${warnings.join("\n")}</system-notification>`, failed: false };
	} catch (applyErr) {
		// The patch files are the only surviving copy of that work — name them.
		return {
			summary: renderIsolationSummary({
				kind: "nested-apply-failed",
				error: caughtText(applyErr),
				nestedPatchPaths: result.nestedPatchPaths,
			}),
			failed: true,
		};
	}
}
