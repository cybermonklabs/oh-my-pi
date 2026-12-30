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
import { logger, postmortem, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import isolationErrorTemplate from "../prompts/tools/isolation-error.md" with { type: "text" };
import isolationSummaryTemplate from "../prompts/tools/isolation-summary.md" with { type: "text" };
import { AgentIdOwnedError, AgentLifecycleManager, spawnIdRefusal } from "../registry/agent-lifecycle";
import { AgentRegistry } from "../registry/agent-registry";
import type { ToolSession } from "../tools";
import { generateCommitMessage } from "../utils/commit-message-generator";
import { trackLateCleanup } from "../utils/late-cleanup";
import type { ExecutorOptions } from "./executor";
import { CANCELLED_BEFORE_START, runSubprocess } from "./executor";
import {
	hasLiveBaselineOwner,
	holdsOnlyBaselineFiles,
	ISOLATION_BASELINE_FILE,
	isolationBaselineSlot,
	makeBaselineDir,
	needsNativeTeardown,
	releaseIsolationSlotHold,
	withdrawBaselineOwner,
	writeRetainedBackend,
} from "./isolation-ownership";
import { releaseAfterRunEnd, type RunEndRelease } from "./run-end-release";
import type { NestedRepoPatch, SingleResult } from "@oh-my-pi/pi-tui/tools/task";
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
 */
function rememberAgentArtifacts(result: SingleResult): SingleResult {
	const { outputPath, patchPath, branchName, nestedPatchPaths } = result;
	if ([outputPath, patchPath, branchName, nestedPatchPaths].some(location => location !== undefined)) {
		AgentRegistry.global().setHistory(result.id, { outputPath, patchPath, branchName, nestedPatchPaths });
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

/**
 * Fingerprint of a captured delta, used to skip rewriting the patch files and
 * re-committing an unchanged workspace on release.
 */
function deltaFingerprint(rootPatch: string, nestedPatches: readonly NestedRepoPatch[]): bigint | number {
	let key = rootPatch;
	for (const { relativePath, patch } of nestedPatches) key += `\0${relativePath}\0${patch}`;
	return Bun.hash(key);
}

/** Build a commit-message callback for branch/nested commits; `undefined` ⇒ fall back to generic message. */
export type BuildCommitMessage = () => undefined | ((diff: string) => Promise<string | null>);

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
		return async (diff: string) => generateCommitMessage(diff, registry, settings, sessionId);
	};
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
	/** Output dir for `${agentId}.patch` and the nested patch files the run and its release write. */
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

/** An isolation delta as captured, before anything is written. */
interface IsolationDelta {
	delta: DeltaPatchResult;
	/** {@link deltaFingerprint} of {@link delta}. */
	fingerprint: bigint | number;
}

/** Capture the isolation delta without writing any of it. */
async function captureIsolationDelta(changes: RunChanges): Promise<IsolationDelta> {
	const delta = await changes.delta();
	return { delta, fingerprint: deltaFingerprint(delta.rootPatch, delta.nestedPatches) };
}

/** `${artifactsDir}/${agentId}.patch`: where an isolated run and its release write the root repo's patch. */
function rootPatchPath(artifactsDir: string, agentId: string): string {
	return path.join(artifactsDir, `${agentId}.patch`);
}

/**
 * Write every part of a captured delta to disk — the root patch and one file
 * per nested repo. Throws when any write fails so nothing captured is ever the
 * only copy.
 */
async function persistIsolationPatch(
	delta: DeltaPatchResult,
	artifactsDir: string,
	agentId: string,
): Promise<IsolationPatchArtifacts> {
	const patchPath = rootPatchPath(artifactsDir, agentId);
	await Bun.write(patchPath, delta.rootPatch);
	const nestedPatchPaths = await persistNestedPatches(artifactsDir, agentId, delta.nestedPatches);
	return {
		patchPath,
		hasRootChanges: delta.rootPatch.trim().length > 0,
		nestedPatches: delta.nestedPatches,
		nestedPatchPaths,
	};
}

/**
 * How an isolated run's changes are read: relative to the state its workspace opened in. Holds no part of that state:
 * the baseline (the parent checkout's uncommitted change, up to the isolation-snapshot budget of diff text) is kept in
 * a file and read back each time it is needed, since a kept-alive run's release holds this for as long as the agent
 * stays parked.
 */
interface RunChanges {
	/** Every change since the workspace opened; diffed against `baseline` when the caller has read it already. */
	delta(baseline?: WorktreeBaseline): Promise<DeltaPatchResult>;
	/** The baseline the workspace opened in, for branch commits. */
	baseline(): Promise<WorktreeBaseline>;
}

/**
 * How many times {@link removeBaseline} tries to remove a baseline dir before it leaves it, and the wait before each
 * retry grows by {@link BASELINE_REMOVAL_BACKOFF_MS}: a file another process holds open (a virus scanner, an indexer)
 * can make a removal fail with EBUSY for a moment.
 */
const BASELINE_REMOVAL_ATTEMPTS = 3;
const BASELINE_REMOVAL_BACKOFF_MS = 20;

/**
 * Read `workspace`'s changes, keeping the baseline in `file` (mode 0600). A workspace that keeps its own starting state
 * ({@link IsolationWorkspace.start}) needs nothing taken now: its baseline is read once, when first needed, and kept
 * there; any other gets its baseline captured before the run begins.
 */
async function trackChanges(workspace: IsolationWorkspace, repoRoot: string, file: string): Promise<RunChanges> {
	const readBaseline = async (): Promise<WorktreeBaseline> => JSON.parse(await Bun.file(file).text());
	const keepBaseline = (baseline: WorktreeBaseline) => fs.writeFile(file, JSON.stringify(baseline), { mode: 0o600 });
	const start = workspace.start;
	if (!start) {
		await keepBaseline(await captureIsolationBaseline(workspace.dir, repoRoot));
		return {
			delta: async known => captureDeltaPatch(workspace.dir, known ?? (await readBaseline())),
			baseline: readBaseline,
		};
	}
	let pending: Promise<void> | undefined;
	const baseline = async (): Promise<WorktreeBaseline> => {
		const kept =
			pending ??
			start
				.baseline()
				.then(keepBaseline)
				.then(
					() => undefined,
					(err: unknown) => {
						pending = undefined;
						throw err;
					},
				);
		pending = kept;
		await kept;
		return readBaseline();
	};
	return {
		delta: async known => {
			const rootPatch = await start.rootPatch();
			if (rootPatch !== undefined) return { rootPatch, nestedPatches: [] };
			return captureDeltaPatch(workspace.dir, known ?? (await baseline()));
		},
		baseline,
	};
}

/**
 * Move a retained isolation workspace out of its deterministic
 * (`repoRoot` + agent id) slot into a globally unique sibling, so a later
 * isolated run with the same id cannot wipe it: `ensureIsolation`
 * unconditionally removes the deterministic base dir before writing its
 * owner marker. The owner marker, `m` mount, and backend sidecar move along,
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
	// This run works in the retained dir now, and no longer in the slot: a later run with this id takes it.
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
	/**
	 * The workspace's task-isolation dir, which holds its owner marker (see `taskIsolationBaseDir`): the workspace's
	 * cleanup removes it, and so does `omp worktree clear` once no live process owns it. {@link retain} moves it. The
	 * run keeps its baseline in a dir beside it (`isolationBaselinePrefix`), which the move leaves where it is.
	 */
	readonly baseDir: string;
	/** Set when the workspace keeps the state it opened in; then no baseline is taken at start. */
	readonly start?: WorkspaceStart;
	/** Keep the workspace past the run (its changes could not be captured) and say where it stays. */
	retain(): Promise<RetainedWorkspace>;
	/** Tear the workspace down. */
	cleanup(): Promise<void>;
}

/**
 * Opens the workspace of one isolated run in `repoRoot` for agent `agentId`; an abort of `signal` (the run's)
 * ends a wait the open is in.
 */
export type OpenWorkspace = (repoRoot: string, agentId: string, signal?: AbortSignal) => Promise<IsolationWorkspace>;

/** Workspaces materialised by the natives PAL, `backend` a hint (`undefined` ⇒ the resolver picks). */
export function nativeWorkspace(backend: IsoBackendKind | undefined): OpenWorkspace {
	return async (repoRoot, agentId, signal) => {
		const handle = await ensureIsolation(repoRoot, agentId, backend, signal);
		return {
			dir: handle.mergedDir,
			baseDir: path.dirname(handle.mergedDir),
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
 * What a kept-alive isolated run's release ({@link keptAliveIsolationRelease}) reads and writes: the workspace, the
 * changes it captures, the run's cleanup state, and the fields of the run's options it names. The agent lifecycle
 * keeps the release hook for as long as it keeps the agent, parked too, and with it all the hook reaches. So the hook
 * reaches neither the run's options nor the baseline. The options carry the caller's callbacks, which reach the
 * spawning task job's tap of the subagent's tool output, and the caller's `deferIrcWakeRelease`, whose scope keeps the
 * run's IRC wake release and through it the subagent's session. The baseline is the parent checkout's uncommitted
 * change, up to the isolation-snapshot budget of diff text; {@link RunChanges} keeps it in the dir at `baselineDir`.
 */
interface IsolationRunState {
	readonly agentId: string;
	readonly artifactsDir: string;
	readonly description: string | undefined;
	/** The caller's own release hook (`ExecutorOptions.onRelease`), run before the workspace is removed. */
	readonly baseRelease: (() => Promise<void>) | undefined;
	/**
	 * The dir {@link changes} keeps the baseline in, a new private dir beside the workspace's task-isolation dir
	 * (`makeBaselineDir`) that holds the run's record too (`writeBaselineOwner`), until a removal of it succeeds.
	 */
	baselineDir?: string;
	workspace?: IsolationWorkspace;
	changes?: RunChanges;
	/** Fingerprint of the delta handed to the caller at run end; a release writes and commits only a changed delta. */
	handedOff?: bigint | number;
	/** Owner jobs or shutdown hooks still going on after the run (`onCleanupDeferred`), which may write the worktree. */
	deferredCleanup?: Promise<void>;
	retainWorkspace: boolean;
	baseReleasePromise?: Promise<void>;
	cleanupPromise?: Promise<void>;
	/**
	 * The cleanup the run's end took over, having found no release asked for and no adoption, and no release in flight
	 * or none that called the hook.
	 */
	runEndCleanup?: Promise<void>;
}

/** Run the caller's release hook, once. */
function releaseRunBase(state: IsolationRunState): Promise<void> {
	state.baseReleasePromise ??= state.baseRelease?.() ?? Promise.resolve();
	return state.baseReleasePromise;
}

/** Run the caller's release hook, then remove the workspace unless it is retained; once. The baseline goes either way. */
function cleanUpIsolatedRun(state: IsolationRunState): Promise<void> {
	state.cleanupPromise ??= (async () => {
		try {
			await releaseRunBase(state);
			if (state.workspace && !state.retainWorkspace) await state.workspace.cleanup();
		} finally {
			await removeBaseline(state);
		}
	})();
	return state.cleanupPromise;
}

/**
 * Remove the dir {@link RunChanges} kept the run's baseline in: nothing reads the baseline again. The run's record in
 * the dir goes first (`withdrawBaselineOwner`), so `omp worktree clear` removes the dir even when this removal fails.
 * The removal is tried up to {@link BASELINE_REMOVAL_ATTEMPTS} times. If every attempt fails, `baselineDir` keeps the
 * dir and a warning names it: the run's next cleanup tries again, and `omp worktree clear` removes it (once this
 * process is gone or launched the slot again, when the record could not be withdrawn either).
 */
async function removeBaseline(state: IsolationRunState): Promise<void> {
	const dir = state.baselineDir;
	if (dir === undefined) return;
	await withdrawBaselineOwner(dir);
	let lastError: unknown;
	for (let attempt = 1; attempt <= BASELINE_REMOVAL_ATTEMPTS; attempt++) {
		try {
			await fs.rm(dir, { recursive: true, force: true });
			if (state.baselineDir === dir) state.baselineDir = undefined;
			return;
		} catch (error) {
			lastError = error;
			if (attempt < BASELINE_REMOVAL_ATTEMPTS) await Bun.sleep(BASELINE_REMOVAL_BACKOFF_MS * attempt);
		}
	}
	logger.warn("Isolated task baseline could not be removed; `omp worktree clear` removes it once the run is gone", {
		agentId: state.agentId,
		path: dir,
		attempts: BASELINE_REMOVAL_ATTEMPTS,
		error: lastError instanceof Error ? lastError.message : String(lastError),
	});
}

/**
 * Remove the baselines beside the task-isolation dir `slot` whose runs are gone or done with them
 * (`hasLiveBaselineOwner`): a killed run's, or one an earlier launch of the slot could not remove. The slot's marker
 * names the launch that opened it now, so a baseline of an earlier launch in this process counts as done with. A live
 * run's baseline stays, and so does a dir named as a baseline that is not one (`holdsOnlyBaselineFiles`). Best effort:
 * a dir that cannot be removed is left to `omp worktree clear`.
 */
async function removeDeadBaselines(slot: string): Promise<void> {
	const parent = path.dirname(slot);
	const names = await fs.readdir(parent).catch(() => [] as string[]);
	for (const name of names) {
		const dir = path.join(parent, name);
		if (isolationBaselineSlot(dir) !== slot) continue;
		try {
			if ((await holdsOnlyBaselineFiles(dir)) && !(await hasLiveBaselineOwner(dir, slot))) {
				await fs.rm(dir, { recursive: true, force: true });
			}
		} catch (error) {
			logger.warn("Isolated task could not remove a dead run's baseline; `omp worktree clear` removes it", {
				path: dir,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/**
 * Keep the run's workspace past the run, its changes not captured. The baseline is not in the dir
 * {@link IsolationWorkspace.retain} moves, so the workspace is always kept, whatever becomes of the baseline: the run's
 * end removes the baseline after this.
 */
async function retainWorkspace(state: IsolationRunState, workspace: IsolationWorkspace): Promise<RetainedWorkspace> {
	state.retainWorkspace = true;
	return workspace.retain();
}

/**
 * A kept-alive run's final capture and cleanup, held until the run-end capture is done with the worktree. Made from
 * `state` alone, outside the run's scope, so the hook the agent lifecycle keeps reaches nothing else of the run (see
 * {@link IsolationRunState}).
 */
function keptAliveIsolationRelease(state: IsolationRunState): RunEndRelease {
	return releaseAfterRunEnd(
		() => releaseKeptAliveRun(state),
		releasing => {
			// Session teardown has only a short grace period. Once the session has
			// stopped, let a signal exit wait for the final capture and backend stop
			// rather than abandoning a large sandbox when that grace period expires.
			const unregister = postmortem.register(`isolation-release:${state.agentId}`, () => releasing, {
				exitOnly: true,
				deadlineMs: 120_000,
				waitMessage: "Finishing isolated task cleanup",
			});
			void releasing.then(unregister, unregister);
		},
	);
}

/** The release {@link keptAliveIsolationRelease} holds. */
async function releaseKeptAliveRun(state: IsolationRunState): Promise<void> {
	// Asked for after the run's end took the cleanup over: nothing is left to capture, only that cleanup to wait for.
	if (state.runEndCleanup) return state.runEndCleanup;
	// Owner jobs or shutdown hooks the run left going on may still write the worktree.
	if (state.deferredCleanup) await state.deferredCleanup;
	const { workspace, changes } = state;
	if (!workspace || !changes || state.retainWorkspace) {
		await cleanUpIsolatedRun(state);
		return;
	}
	try {
		let captured: IsolationDelta;
		let patchResult: IsolationPatchArtifacts;
		try {
			captured = await captureIsolationDelta(changes);
			// Unchanged since the run's end: the caller already holds this
			// delta (its patch files and, in branch mode, its task branch, or
			// the error that names them), so the release writes and commits
			// nothing.
			if (captured.fingerprint === state.handedOff) return;
			patchResult = await persistIsolationPatch(captured.delta, state.artifactsDir, state.agentId);
		} catch (captureErr) {
			const retained = await retainWorkspace(state, workspace);
			throw new Error(
				renderIsolationError({
					kind: "patch-capture-failed",
					message: captureErr instanceof Error ? captureErr.message : String(captureErr),
					retainedDir: retained.dir,
					sidecarMissing: !retained.sidecarOk,
				}),
			);
		}
		AgentRegistry.global().setHistory(state.agentId, {
			patchPath: patchResult.patchPath,
			nestedPatchPaths: patchResult.nestedPatchPaths,
		});
		const commitResult = await commitToBranch(
			workspace.dir,
			await changes.baseline(),
			state.agentId,
			state.description,
			undefined,
			captured.delta,
		);
		AgentRegistry.global().setHistory(state.agentId, {
			patchPath: patchResult.patchPath,
			branchName: commitResult?.branchName,
			nestedPatchPaths: patchResult.nestedPatchPaths,
		});
	} finally {
		await cleanUpIsolatedRun(state);
	}
}

/**
 * Run a subagent inside an isolation worktree and capture its changes.
 *
 * Branch mode: on success, commits the diff onto `omp/task/${agentId}` and
 * returns `branchName` + `nestedPatches` (+ `nestedPatchPaths`). It also
 * writes the committed root diff to `${artifactsDir}/${agentId}.patch` and
 * names it in the agent's registry history (`patchPath`), as a record for the
 * Agent Hub; the result does not name it. On commit
 * failure the still-live isolation diff is written to
 * `${artifactsDir}/${agentId}.patch`, the task branch is kept when it already
 * carries commits (deleted otherwise), and `result.error` carries the
 * merge-failure message plus recovery hint.
 *
 * Patch mode: on success, writes `${artifactsDir}/${agentId}.patch` plus one
 * `${agentId}.nested-<n>-<path>.patch` per nested repo and returns
 * `patchPath` + `nestedPatches` + `nestedPatchPaths`.
 *
 * Failure paths preserve the underlying `SingleResult` whenever possible so
 * the caller can still surface the subagent's output; only isolation setup
 * itself routes through {@link IsolatedRunOptions.buildFailureResult}, and so
 * does a launch for an id another agent holds, refused before its workspace
 * opens so the holder's workspace, patches, branch and record stay as they were,
 * and one cancelled while it waits to learn whether the id is free (`aborted`).
 *
 * Kept-alive runs retain the isolation handle through idle/parked lifecycle
 * transitions, then capture final changes and clean up on release. A release
 * that comes while the run is still ending (a refused adoption, a release as
 * the run finishes) waits for the run-end capture, so it never removes the
 * worktree that capture reads. A release that took the agent's adoption
 * before the run's end calls the hook only once it has disposed the agent's
 * session, and the run's end leaves the cleanup to it. A run's end that found
 * no release asked for and no adoption takes the cleanup over: at once when no
 * release is in flight, else once none is left, if none of them called the
 * hook. A release called after that captures nothing. A release also waits for
 * the cleanup the run deferred (owner jobs, shutdown hooks), which may still
 * write the worktree. A failed run's end does not wait for it, so a release
 * asked for before that end, which waits for it, goes on after the result; so
 * does a release still in flight as any run ends. The caller's deferred
 * cleanup waits for either ({@link ExecutorOptions.onCleanupDeferred}).
 * One-shot and failed startup paths clean up in `finally`. If captured
 * changes cannot be written to disk, the workspace is retained under a unique
 * `.retained-*` sibling and its path is named in the resulting error. A
 * cleanup the run's end takes over that fails moves what it left there too:
 * once the changes were captured, the result keeps its outcome and names the
 * path (`isolationLeftover`); with nothing captured, the run fails with an
 * error that names it, or, when that cleanup goes on after a failed run's
 * result, the log does.
 */
export async function runIsolatedSubprocess(opts: IsolatedRunOptions): Promise<SingleResult> {
	/** What this run shares with its kept-alive release; see {@link IsolationRunState}. */
	const state: IsolationRunState = {
		agentId: opts.agentId,
		artifactsDir: opts.artifactsDir,
		description: opts.description,
		baseRelease: opts.baseOptions.onRelease,
		retainWorkspace: false,
	};
	/** Set once the run's end has waited for the cleanup the run deferred; a failed run's end goes on without it. */
	let deferredCleanupAwaited = false;
	/**
	 * Where what a run-end cleanup that failed after the capture left of the workspace is kept, out of the id's slot
	 * (`keepLeftover`).
	 */
	let leftover: string | undefined;
	/**
	 * The result a run's end hands back once it captured the run's changes; a cleanup the end waits for may add
	 * `leftover` to it.
	 */
	let returned: SingleResult | undefined;
	/** The run's IRC wake hold, released only once the run-end capture is done. */
	let releaseIrcWakes: (() => void) | undefined;
	/** The launch reservation of the id this launch holds, from the registry on main. */
	let reservation: string | undefined;
	/** Set as the launch hands over to the subagent's own run, which starts its session. */
	let subprocessStarted = false;
	/** The result of a launch its caller cancelled before it started: the reason a direct launch gives then. */
	const cancelledBeforeStart = (): SingleResult => ({
		...opts.buildFailureResult(new Error(CANCELLED_BEFORE_START)),
		isolated: true,
		aborted: true,
		abortReason: CANCELLED_BEFORE_START,
	});
	/** The id is another launch's or agent's; a launch its caller cancelled meanwhile reports the cancel. */
	const refusal = (error: AgentIdOwnedError = new AgentIdOwnedError(opts.agentId)): SingleResult =>
		opts.baseOptions.signal?.aborted
			? cancelledBeforeStart()
			: {
					...opts.buildFailureResult(error),
					isolated: true,
				};
	/** The run's end takes the cleanup over ({@link IsolationRunState.runEndCleanup}), after the cleanup the run deferred. */
	/**
	 * Keep what a run-end cleanup that failed left of the workspace: move it out of the id's slot (`retain`), so a later
	 * launch of the id neither deletes it nor fails on it again. A move that fails too leaves it in the slot; the path
	 * then said is the slot's, with both errors. When the run's changes were captured ({@link IsolationRunState.handedOff}),
	 * the caller holds them and the run keeps its result: the path goes to `leftover`. When they were not (a failed run,
	 * or a run that threw before its capture), what is left may be their only copy: this throws an error that says where
	 * it is.
	 */
	const keepLeftover = async (error: unknown): Promise<void> => {
		// Only a run whose workspace opened takes its cleanup over.
		const workspace = state.workspace;
		if (!workspace) throw error;
		const message = error instanceof Error ? error.message : String(error);
		state.retainWorkspace = true;
		let kept = workspace.dir;
		let retainError: string | undefined;
		try {
			kept = (await retainWorkspace(state, workspace)).dir;
		} catch (moveError) {
			retainError = moveError instanceof Error ? moveError.message : String(moveError);
		}
		if (state.handedOff === undefined) {
			const moveFailure =
				retainError === undefined
					? ""
					: `; moving it out of the id's slot failed too, so a later launch of the id may delete it: ${retainError}`;
			throw new Error(
				`Isolated task cleanup failed before the run's changes were captured; what it left of the workspace is kept at ${kept}: ${message}${moveFailure}`,
				{ cause: error },
			);
		}
		leftover = kept;
		logger.warn("Isolated task cleanup failed; its workspace was left", {
			agentId: opts.agentId,
			path: kept,
			error: message,
			...(retainError === undefined ? {} : { retainError }),
		});
	};
	const takeCleanupOver = (): Promise<void> => {
		const cleanup = state.deferredCleanup
			? state.deferredCleanup.then(() => cleanUpIsolatedRun(state))
			: cleanUpIsolatedRun(state);
		// A cleanup that fails leaves the workspace to `keepLeftover`.
		state.runEndCleanup = cleanup.catch(keepLeftover);
		return state.runEndCleanup;
	};
	/**
	 * Capture the run's delta and write all of it to disk for the caller, which then holds it
	 * ({@link IsolationRunState.handedOff}). Throws when a write fails ({@link persistIsolationPatch}).
	 */
	const handOffPatch = async (runChanges: RunChanges): Promise<IsolationPatchArtifacts> => {
		const captured = await captureIsolationDelta(runChanges);
		const artifacts = await persistIsolationPatch(captured.delta, opts.artifactsDir, opts.agentId);
		state.handedOff = captured.fingerprint;
		return artifacts;
	};
	const isolationRelease = keptAliveIsolationRelease(state);
	try {
		// A launch cancelled before it started reports that, as a direct launch does, whoever holds the id.
		if (opts.baseOptions.signal?.aborted) return cancelledBeforeStart();
		// The workspace slot is keyed by the id, and an agent holding the id owns the
		// checkout there: the id must be free before the workspace opens. The launch
		// reserves the id in main's registry, in one step with checking that no other
		// launch on any thread holds it, then asks whether the id is free while it
		// holds that reservation. A parked agent's reviver factories may take a while
		// to say whether it can come back: a cancel ends that wait at once, before any
		// workspace opens (the reservation goes in `finally`), and the reclaim sees the
		// cancel and keeps the parked agent.
		const registry = AgentRegistry.global();
		reservation = registry.reserveLaunch(opts.agentId);
		if (reservation === undefined) return refusal();
		const { signal } = opts.baseOptions;
		let owned: AgentIdOwnedError | undefined;
		try {
			owned = await untilAborted(signal, spawnIdRefusal(registry, opts.agentId, { signal }));
		} catch (error) {
			if (signal?.aborted) return cancelledBeforeStart();
			throw error;
		}
		if (owned) return refusal(owned);
		const workspace = await opts.openWorkspace(opts.context.repoRoot, opts.agentId, opts.baseOptions.signal);
		state.workspace = workspace;
		const isolationDir = workspace.dir;
		// A killed run with this id, or an earlier launch of it in this process, may have left its baseline here.
		await removeDeadBaselines(workspace.baseDir);
		state.baselineDir = await makeBaselineDir(workspace.baseDir, opts.agentId);
		const runChanges = await trackChanges(
			workspace,
			opts.context.repoRoot,
			path.join(state.baselineDir, ISOLATION_BASELINE_FILE),
		);
		state.changes = runChanges;
		subprocessStarted = true;
		const result = await runSubprocess({
			...opts.baseOptions,
			worktree: isolationDir,
			launchReservation: reservation,
			preloadedExtensionPaths: undefined,
			preloadedPreparedExtensions: undefined,
			preloadedCustomToolPaths: undefined,
			onCleanupDeferred: completion => {
				state.deferredCleanup = completion;
				opts.baseOptions.onCleanupDeferred?.(completion);
			},
			// One-shot runs get the caller's release alone (it never touches the
			// worktree): their `finalizeSubagentLifecycle` calls `onRelease` before
			// this function's post-run capture, so the handle must survive until the
			// `finally` below cleans it up. Only kept-alive runs hand full
			// capture+cleanup to the agent lifecycle, which may also ask for it
			// before that capture: `isolationRelease` then holds it until the `finally`.
			onRelease: opts.baseOptions.keepAlive === false ? () => releaseRunBase(state) : isolationRelease.onRelease,
			deferIrcWakeRelease: release => {
				releaseIrcWakes = release;
			},
		});
		opts.onSubprocessResult?.(result);
		// A successful result cannot be captured while deferred owner jobs or
		// shutdown hooks may still write the worktree. Failed runs skip capture,
		// so their cleanup remains asynchronous.
		if (state.deferredCleanup && result.exitCode === 0) {
			await state.deferredCleanup;
			deferredCleanupAwaited = true;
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
					opts.buildCommitMessage?.(),
					await runChanges.delta(baseline),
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
				const msg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
				try {
					const artifacts = await handOffPatch(runChanges);
					returned = rememberAgentArtifacts({
						...result,
						...artifacts,
						error: renderIsolationError({ kind: "merge-failed", message: msg, rescueBranch }),
					});
					return returned;
				} catch (patchErr) {
					const retained = await retainWorkspace(state, workspace);
					return rememberAgentArtifacts({
						...result,
						error: renderIsolationError({
							kind: "merge-failed",
							message: msg,
							captureError: patchErr instanceof Error ? patchErr.message : String(patchErr),
							rescueBranch,
							retainedDir: retained.dir,
							sidecarMissing: !retained.sidecarOk,
						}),
					});
				}
			}
			state.handedOff = deltaFingerprint(commitResult?.rootPatch ?? "", commitResult?.nestedPatches ?? []);
			// The task branch holds the root-repo work; its diff in `<id>.patch`
			// is only the agent's record (the Agent Hub's patch, a later scan of
			// the artifacts), as every successful end writes one. The result
			// does not name it, so the merge reads the branch alone, and a record
			// that cannot be written loses no work.
			const patchPath = rootPatchPath(opts.artifactsDir, opts.agentId);
			try {
				await Bun.write(patchPath, commitResult?.rootPatch ?? "");
				AgentRegistry.global().setHistory(opts.agentId, { patchPath });
			} catch (patchErr) {
				await fs.rm(patchPath, { force: true }).catch(() => undefined);
				logger.warn("Isolated task root patch could not be written", {
					agentId: opts.agentId,
					error: patchErr instanceof Error ? patchErr.message : String(patchErr),
				});
			}
			// Nested-repo patches exist only in memory until written; the
			// workspace goes away in `finally`.
			try {
				const nestedPatchPaths = await persistNestedPatches(
					opts.artifactsDir,
					opts.agentId,
					commitResult?.nestedPatches ?? [],
				);
				returned = rememberAgentArtifacts({
					...result,
					branchName: commitResult?.branchName,
					branchBaseSha: commitResult?.baseSha,
					nestedPatches: commitResult?.nestedPatches,
					nestedPatchPaths,
				});
				return returned;
			} catch (persistErr) {
				const retained = await retainWorkspace(state, workspace);
				return rememberAgentArtifacts({
					...result,
					branchName: commitResult?.branchName,
					branchBaseSha: commitResult?.baseSha,
					nestedPatches: commitResult?.nestedPatches,
					error: renderIsolationError({
						kind: "nested-capture-failed",
						message: persistErr instanceof Error ? persistErr.message : String(persistErr),
						retainedDir: retained.dir,
						sidecarMissing: !retained.sidecarOk,
					}),
				});
			}
		}
		if (result.exitCode === 0) {
			try {
				const artifacts = await handOffPatch(runChanges);
				returned = rememberAgentArtifacts({ ...result, ...artifacts });
				return returned;
			} catch (patchErr) {
				const retained = await retainWorkspace(state, workspace);
				return rememberAgentArtifacts({
					...result,
					error: renderIsolationError({
						kind: "patch-capture-failed",
						message: patchErr instanceof Error ? patchErr.message : String(patchErr),
						retainedDir: retained.dir,
						sidecarMissing: !retained.sidecarOk,
					}),
				});
			}
		}
		return rememberAgentArtifacts(result);
	} catch (err) {
		// The caller gets the reason in its result; the log names it too, since a run that failed before its
		// workspace opened has no session and so writes nothing else under its id.
		logger.warn("Isolated task failed", {
			agentId: opts.agentId,
			workspaceOpened: state.workspace !== undefined,
			error: err instanceof Error ? err.message : String(err),
		});
		const failure = opts.buildFailureResult(err);
		if (!opts.baseOptions.signal?.aborted) return rememberAgentArtifacts(failure);
		// A launch its caller cancelled is cancelled. One cancelled before its session started (the workspace open
		// waits on the signal) gives the reason a direct launch cancelled before start gives.
		return rememberAgentArtifacts({
			...failure,
			aborted: true,
			abortReason: subprocessStarted ? failure.error : CANCELLED_BEFORE_START,
		});
	} finally {
		/** The workspace cleanup this `finally` hands on to go on after the result. */
		let handedOn: Promise<unknown> | undefined;
		try {
			// The run-end capture is done with the worktree. A release asked for
			// before now captures and cleans up from here, and owns the cleanup; the
			// caller gets the result once that is over, unless the release waits for
			// a deferred cleanup this run's end went on without (a failed run's):
			// it then goes on as late cleanup, as the cleanup below does, and the
			// caller's deferred cleanup (the removal of the artifacts directory the
			// release writes to) waits for it. The caller keeps the last completion
			// it is handed, and this one ends only after the earlier one, which the
			// release waits for first.
			const keptAlive = opts.baseOptions.keepAlive !== false;
			const lifecycle = AgentLifecycleManager.global();
			const released = isolationRelease.end();
			if (released && state.deferredCleanup && !deferredCleanupAwaited) {
				trackLateCleanup(released, { agentId: opts.agentId, resource: "isolation" });
				handedOn = released;
				opts.baseOptions.onCleanupDeferred?.(released.catch(() => undefined));
			} else if (released) {
				await released.catch(error => {
					logger.warn("Isolated task release failed", {
						agentId: opts.agentId,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			} else if (state.retainWorkspace) {
				// The retained workspace keeps the changes, and nothing reads the
				// baseline again. A removal that fails leaves it to a kept-alive
				// run's release, and to `omp worktree clear`.
				await removeBaseline(state);
			} else if (!state.workspace || (keptAlive && lifecycle.has(opts.agentId))) {
				// Nothing is left to clean up here, or an adoption holds the agent:
				// its release captures and cleans up. Read before `isReleasing` (on a
				// worker each read is a synchronous round trip to the main thread,
				// which goes on meanwhile): a release that dropped the adoption
				// before this read marked the agent releasing in the same
				// synchronous step, and cannot end before the second read, since it
				// awaits the hook, which on a worker needs this thread. A release
				// that starts between the reads finds no adoption, calls no hook and
				// leaves the cleanup to this run's end.
			} else if (keptAlive && lifecycle.isReleasing(opts.agentId)) {
				// A release of the agent is in flight, and nothing called the hook
				// yet. One that took the agent's adoption calls it once it has
				// disposed the agent's session, and captures and cleans up then,
				// after the cleanup this run deferred; one that took none calls no
				// hook. On a worker, the `adopt` such a release refuses calls the
				// hook from the main thread asynchronously; when this run's job
				// manager lives on the main thread, that call reaches this thread
				// before this `finally`, since the owner-job reap after the run's
				// finalize is then a round trip on the same ordered link (the
				// takeover below relies on that too). Once no release is left (on a
				// worker, a hook call made before then reaches this thread first),
				// the completion is the release the hook started, or, when nothing
				// called the hook, the cleanup this run's end takes over then. It
				// goes on after the result, and the caller's deferred cleanup (the
				// removal of the artifacts directory the release writes to) waits
				// for it; this completion ends after the earlier one, which the
				// release or that cleanup waits for first.
				const completion = lifecycle
					.whenReleased(opts.agentId)
					.then(() => isolationRelease.settled ?? takeCleanupOver());
				trackLateCleanup(completion, { agentId: opts.agentId, resource: "isolation" });
				handedOn = completion;
				opts.baseOptions.onCleanupDeferred?.(completion.catch(() => undefined));
			} else {
				// No release was asked for or is in flight, and no adoption holds
				// the agent: this run's end takes the cleanup over, which a release
				// called later only waits for. A failed run's end went on without
				// the cleanup the run deferred, which must end first, so that run's
				// cleanup goes on after the result. Any other end waits for it: a
				// cleanup that fails then names in the result where it kept the
				// workspace, or fails the run when nothing was captured
				// ({@link keepLeftover}).
				const cleanup = takeCleanupOver();
				if (state.deferredCleanup && !deferredCleanupAwaited) {
					trackLateCleanup(cleanup, { agentId: opts.agentId, resource: "isolation" });
					handedOn = cleanup;
				} else {
					await cleanup;
					if (returned && leftover !== undefined) returned.isolationLeftover = leftover;
				}
			}
		} finally {
			// The run's end is done with the worktree, whether its cleanup succeeded or threw: a held peer message may
			// now wake a turn in it. A throw that skipped this release kept the agent owing those messages a turn, so
			// the lifecycle never parked it.
			if (releaseIrcWakes && opts.baseOptions.deferIrcWakeRelease)
				opts.baseOptions.deferIrcWakeRelease(releaseIrcWakes);
			else releaseIrcWakes?.();
			// The id is this launch's until the workspace cleanup this `finally` hands on, and the cleanup the run
			// deferred, have settled, whether they succeed or fail: until then a second launch of the id would open
			// its workspace where that cleanup still deletes.
			const held = reservation;
			if (held !== undefined) {
				const registry = AgentRegistry.global();
				const release = () => registry.releaseLaunch(opts.agentId, held);
				const pending = [handedOn, state.deferredCleanup].filter(cleanup => cleanup !== undefined);
				if (pending.length > 0) void Promise.allSettled(pending).then(release);
				else release();
			}
		}
	}
}

export interface IsolationMergeOptions {
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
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
				// Idempotence: declare a no-op only when the reverse patch applies AND
				// the forward patch does not. `--reverse --check` alone can theoretically
				// succeed if the file happens to carry the postimage at another location
				// via git-apply's fuzz factor; requiring the forward check to fail
				// removes that ambiguity while still catching true already-applied
				// runs. Reads only — neither call touches the worktree, unlike
				// `--3way --check`, which exits 0 even when the real apply would
				// leave conflict markers and unmerged index entries.
				const [alreadyApplied, forwardApplies] = await Promise.all([
					repo.canApplyPatch(normalized, { reverse: true }).catch(() => false),
					repo.canApplyPatch(normalized, {}).catch(() => false),
				]);
				hadAnyChanges = false;
				if (alreadyApplied && !forwardApplies) {
					changesApplied = true;
				} else if (forwardApplies) {
					changesApplied = true;
					try {
						await repo.applyPatch(normalized, {});
						hadAnyChanges = true;
					} catch {
						changesApplied = false;
					}
				} else {
					changesApplied = false;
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
				error: mergeErr instanceof Error ? mergeErr.message : String(mergeErr),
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

/**
 * Apply nested-repo patches after the parent merge phase. Centralizes the
 * three-way gate (exitCode/aborted, patch-mode failed parent, branch-mode
 * branch-merged) and the non-fatal failure handling so `TaskTool` and the
 * eval `agent()` bridge use one implementation.
 *
 * Returns a system-notification suffix to append to the parent merge summary,
 * or an empty string when nothing was applied or the nested apply succeeded.
 */
export async function applyEligibleNestedPatches(opts: NestedPatchApplyOptions): Promise<string> {
	const { result, repoRoot, mergeMode, changesApplied, mergedBranchForNestedPatches, commitMessage } = opts;
	if (mergeMode === "patch" && changesApplied === false) return "";
	const nestedPatches = result.nestedPatches ?? [];
	const eligible =
		nestedPatches.length > 0 &&
		result.exitCode === 0 &&
		!result.aborted &&
		(mergeMode !== "branch" || mergedBranchForNestedPatches);
	if (!eligible) return "";
	try {
		const warnings = await applyNestedPatches(repoRoot, nestedPatches, commitMessage);
		if (warnings.length === 0) return "";
		return `\n\n<system-notification>${warnings.join("\n")}</system-notification>`;
	} catch (applyErr) {
		// Nested patch failures are non-fatal to the parent merge, but the patch
		// files are the only surviving copy of that work — name them.
		return renderIsolationSummary({
			kind: "nested-apply-failed",
			error: applyErr instanceof Error ? applyErr.message : String(applyErr),
			nestedPatchPaths: result.nestedPatchPaths,
		});
	}
}
