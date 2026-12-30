import { heapStats } from "bun:jsc";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __resetDirsFromEnvForTests, logger, postmortem, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { type MockHandler, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { ISOLATION_OWNER_FILE } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import {
	nativeWorkspace,
	type OpenWorkspace,
	runIsolatedSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { Cleanups, runEach } from "../helpers/cleanup";
import {
	callLoader,
	fileIdentity,
	LAUNCH_STORAGES,
	launchSettings,
	mcpViewOf,
	mockModels,
	onWorkerPool,
	openStorageLeg,
	parkRevivableOwner,
	recordClaims,
	recordFrames,
	recordOf,
	startHomedParentWorker,
	storedEntries,
	treeEntries,
} from "../helpers/launch-fixtures";
import { holdsReservation, recordReservations } from "../helpers/launch-reservation";
import { letRefusedReleaseRun } from "../helpers/release-race";
import { createSessionDefaults } from "../helpers/session-defaults";

const tempRoots: string[] = [];
/** Order of worktree captures, cleanups and branch commits, and of the run's IRC wake release. */
let events: string[] = [];
/** The parent whose end releases the agents of the release-race tests below. */
const RELEASING_PARENT = "IsolationReleaseParent";
const BASELINE = {
	root: { repoRoot: "/repo", headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
	nested: [],
};
/** The agent's work in its worktree, as a capture writes it. */
const WORK_PATCH = "diff --git a/task.txt b/task.txt\n+work\n";
/** A nested repo's part of the agent's work. */
const NESTED_PATCH = "diff --git a/lib.txt b/lib.txt\n+nested\n";

afterEach(async () => {
	vi.restoreAllMocks();
	events = [];
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

function result(id: string): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "Do work",
		assignment: "Do work",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
	};
}

function agentSession(dispose: () => Promise<void>): AgentSession {
	return { ...createSessionDefaults(), dispose } as unknown as AgentSession;
}

/** The run's own `finalizeSubagentLifecycle` for a kept-alive isolated agent that finished its turn. */
function finalizeFinished(id: string, session: AgentSession, onRelease?: () => Promise<void>): Promise<void> {
	return executorModule.finalizeSubagentLifecycle({
		id,
		session,
		aborted: false,
		keepAlive: true,
		isolated: true,
		agentIdleTtlMs: 0,
		reviveSession: async () => session,
		onRelease,
	});
}

/**
 * The handle `ensureIsolation` returns for a native workspace in a new task-isolation dir, which the run keeps its
 * baseline in; the dir goes after the test.
 */
async function isolationHandle(): Promise<worktreeModule.IsolationHandle> {
	const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-slot-"));
	tempRoots.push(baseDir);
	return {
		mergedDir: path.join(baseDir, "m"),
		backend: natives.IsoBackendKind.Rcopy,
		fellBack: false,
		fallbackReason: null,
	};
}

/**
 * Runs the kept-alive isolated agent `id` in `mergeMode`, its patch files written to `artifactsDir`, for a caller that
 * takes the run's deferred cleanup over through `onCleanupDeferred` when given.
 */
function runIsolated(
	id: string,
	mergeMode: "patch" | "branch",
	artifactsDir: string,
	onCleanupDeferred?: (completion: Promise<void>) => void,
): Promise<SingleResult> {
	return runIsolatedSubprocess({
		baseOptions: {
			cwd: "/repo",
			agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
			task: "Do work",
			index: 0,
			id,
			onCleanupDeferred,
		},
		context: { repoRoot: "/repo" },
		openWorkspace: nativeWorkspace(undefined),
		agentId: id,
		mergeMode,
		artifactsDir,
		buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
	});
}

/**
 * Runs a kept-alive branch-mode isolated agent whose workspace delta is
 * `runEndPatch` when it finishes and `releasePatch` when it is released, and
 * returns how many times a task branch was committed.
 */
async function commitsAcrossRelease(
	id: string,
	runEndPatch: string,
	releasePatch: string,
	options: { cleanup?: () => Promise<void>; afterRun?: () => Promise<void> } = {},
): Promise<number> {
	const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-"));
	tempRoots.push(artifactsDir);
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue(await isolationHandle());
	vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(BASELINE);
	vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(options.cleanup ?? (async () => {}));
	vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: releasePatch, nestedPatches: [] });
	const commitSpy = vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
		events.push("commit");
		return { branchName: `omp/task/${id}`, baseSha: "base", rootPatch: runEndPatch, nestedPatches: [] };
	});
	const session = agentSession(async () => {});
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		AgentRegistry.global().register({
			id: options.id,
			displayName: options.id,
			kind: "sub",
			session,
			sessionFile: `/tmp/${options.id}.jsonl`,
			status: "running",
		});
		// A held peer message would wake a turn in the worktree once released.
		options.deferIrcWakeRelease?.(() => events.push("irc wakes released"));
		await finalizeFinished(options.id, session, options.onRelease);
		return result(options.id);
	});

	await runIsolated(id, "branch", artifactsDir);
	if (options.afterRun) await options.afterRun();
	else await AgentLifecycleManager.global().release(id);
	return commitSpy.mock.calls.length;
}

/**
 * Runs a kept-alive isolated agent (patch mode unless `variant.mergeMode` says otherwise) under
 * {@link RELEASING_PARENT} in a real worktree directory that holds its work in `task.txt`, beside a nested repo's
 * fixed patch. A capture reads that file and the cleanup removes the directory, so a capture after the cleanup fails
 * as git fails in a removed worktree; each capture, cleanup and task-branch commit (which commits the delta it is
 * given, or throws `variant.commitError` when given) goes to {@link events}. The worktree reports `variant.backend`
 * (Rcopy unless given). `finish` ends the run once its subagent is registered with `session`, given the release hook
 * the run hands over; the run then succeeds, or with `variant.failed` fails, or with `variant.failedWithLateCleanup`
 * fails and leaves that cleanup going on (`onCleanupDeferred`). With `variant.blockRootPatch`, a directory holds the
 * place of `<id>.patch`, so no root patch can be written. Returns the run's result, the directory holding its worktree
 * slot, its artifacts directory and worktree, how many captures and task-branch commits were tried so far, the first
 * cleanup's end, and the last completion the run handed on (`onCleanupDeferred`), which its caller keeps, as
 * `runStructuredSubagent` does.
 */
async function runInWorktree(
	id: string,
	session: AgentSession,
	finish: (onRelease: () => Promise<void>) => Promise<void>,
	variant: {
		mergeMode?: "patch" | "branch";
		commitError?: Error;
		backend?: natives.IsoBackendKind;
		failed?: boolean;
		failedWithLateCleanup?: Promise<void>;
		blockRootPatch?: boolean;
	} = {},
): Promise<{
	settled: SingleResult;
	root: string;
	artifactsDir: string;
	worktree: string;
	captures: () => number;
	commits: () => number;
	cleanedUp: Promise<void>;
	handedOn: () => Promise<void> | undefined;
}> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-race-"));
	tempRoots.push(root);
	const slot = path.join(root, "slot");
	const worktree = path.join(slot, "merged");
	const artifactsDir = path.join(root, "artifacts");
	await Bun.write(path.join(worktree, "task.txt"), "work\n");
	await fs.mkdir(artifactsDir);
	if (variant.blockRootPatch) await fs.mkdir(path.join(artifactsDir, `${id}.patch`));
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
		mergedDir: worktree,
		backend: variant.backend ?? natives.IsoBackendKind.Rcopy,
		fellBack: false,
		fallbackReason: null,
	});
	vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(BASELINE);
	const captureSpy = vi.spyOn(worktreeModule, "captureDeltaPatch").mockImplementation(async dir => {
		let work: string;
		try {
			work = await Bun.file(path.join(dir, "task.txt")).text();
		} catch (error) {
			events.push("capture of a removed worktree");
			throw error;
		}
		events.push("capture");
		return {
			rootPatch: `diff --git a/task.txt b/task.txt\n+${work}`,
			nestedPatches: [{ relativePath: "vendor/lib", patch: NESTED_PATCH }],
		};
	});
	const cleanedUp = Promise.withResolvers<void>();
	vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {
		events.push("cleanup");
		await fs.rm(slot, { recursive: true, force: true });
		cleanedUp.resolve();
	});
	const commitSpy = vi
		.spyOn(worktreeModule, "commitToBranch")
		.mockImplementation(async (_dir, _baseline, _taskId, _description, _commitMessage, delta) => {
			events.push("commit");
			if (variant.commitError) throw variant.commitError;
			return {
				branchName: `omp/task/${id}`,
				baseSha: "base",
				rootPatch: delta?.rootPatch ?? "",
				nestedPatches: delta?.nestedPatches ?? [],
			};
		});
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			parentId: RELEASING_PARENT,
			session,
			sessionFile: path.join(root, `${id}.jsonl`),
			status: "running",
		});
		if (!options.onRelease) throw new Error("Expected a release hook for a kept-alive isolated run");
		await finish(options.onRelease);
		if (variant.failedWithLateCleanup) options.onCleanupDeferred?.(variant.failedWithLateCleanup);
		else if (!variant.failed) return result(id);
		return { ...result(id), exitCode: 1, error: "agent failed" };
	});

	let lastCompletion: Promise<void> | undefined;
	const settled = await runIsolated(id, variant.mergeMode ?? "patch", artifactsDir, completion => {
		lastCompletion = completion;
	});
	return {
		settled,
		root,
		artifactsDir,
		worktree,
		captures: () => captureSpy.mock.calls.length,
		commits: () => commitSpy.mock.calls.length,
		cleanedUp: cleanedUp.promise,
		handedOn: () => lastCompletion,
	};
}

/**
 * The caller's removal of its temporary artifacts directory, started once `handedOn` (the last completion the run
 * handed on) settles, as `runStructuredSubagent` does; it goes to {@link events}.
 */
function removeArtifactsAfter(handedOn: Promise<void> | undefined, artifactsDir: string): Promise<void> {
	return (handedOn ?? Promise.resolve()).then(async () => {
		events.push("artifacts removal");
		await fs.rm(artifactsDir, { recursive: true, force: true });
	});
}

describe("isolated agent release", () => {
	it("does not re-commit a workspace that is unchanged since the run-end branch", async () => {
		expect(await commitsAcrossRelease("ReleaseUnchanged", WORK_PATCH, WORK_PATCH)).toBe(1);
	});

	it("commits follow-up work made after the run-end branch", async () => {
		expect(await commitsAcrossRelease("ReleaseChanged", WORK_PATCH, `${WORK_PATCH}+follow-up\n`)).toBe(2);
	});

	it("lets held peer messages wake the agent only after the run-end branch is committed", async () => {
		await commitsAcrossRelease("ReleaseAfterCapture", WORK_PATCH, WORK_PATCH);
		expect(events).toEqual(["commit", "irc wakes released"]);
	});

	it("keeps a timed-out shutdown release alive until the sandbox is removed", async () => {
		const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "omp-signal-isolation-"));
		tempRoots.push(sandbox);
		const finishCleanup = Promise.withResolvers<void>();
		const registrations = vi.spyOn(postmortem, "register");
		await commitsAcrossRelease("ReleaseAfterDeadline", WORK_PATCH, WORK_PATCH, {
			cleanup: async () => {
				await finishCleanup.promise;
				await fs.rm(sandbox, { recursive: true });
			},
			afterRun: async () => {
				await AgentLifecycleManager.global().dispose({ deadlineAt: Date.now() });
				expect(
					await fs.stat(sandbox).then(
						() => true,
						() => false,
					),
				).toBe(true);
				const signalRelease = registrations.mock.calls.find(
					([id]) => id === "isolation-release:ReleaseAfterDeadline",
				)?.[1];
				expect(signalRelease).toBeDefined();
				const awaitedCleanup = signalRelease?.(postmortem.Reason.SIGHUP);
				finishCleanup.resolve();
				await awaitedCleanup;
				expect(
					await fs.stat(sandbox).then(
						() => true,
						() => false,
					),
				).toBe(false);
			},
		});
	});
});

describe("isolated agent released as its run finishes", () => {
	it("captures the run's patch before the release of a refused adoption removes the worktree", async () => {
		// If this regresses, the adoption the release refuses starts the agent's release hook at once: it commits a
		// task branch for the run's own unchanged work and removes the worktree while the run's end still captures
		// it, so the run reports a failed capture, or names a patch of a half-removed worktree that its parent merges.
		const id = "ReleasedWhileFinishing";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		let hookCalls = 0;
		const { settled, artifactsDir, commits } = await runInWorktree(id, session, async onRelease => {
			// The parent's end (an ACP close) releases the agent, and holds it while it disposes its session.
			const releasing = AgentLifecycleManager.global().releaseUnder(RELEASING_PARENT);
			let hook: Promise<void> | undefined;
			await finalizeFinished(id, session, () => {
				hookCalls++;
				hook = onRelease();
				return hook;
			});
			await letRefusedReleaseRun(hook);
			disposing.resolve();
			await releasing;
		});

		expect(settled.error).toBeUndefined();
		expect(settled.patchPath).toBe(path.join(artifactsDir, `${id}.patch`));
		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).text()).toBe(WORK_PATCH);
		expect(events).toEqual(["capture", "capture", "cleanup"]);
		expect(commits()).toBe(0);
		expect(hookCalls).toBe(1);
	});

	it("captures the run's patch of an agent released before its run finalized, whose finalize runs the hook", async () => {
		// If this regresses, the finalize, which finds the agent gone and runs its release hook itself, lets the hook
		// commit a task branch and remove the worktree before the run's end captures it, or never returns: the hook
		// waits for the run's end, which waits for the finalize.
		const id = "ReleasedBeforeFinalize";
		const session = agentSession(async () => {});
		let hookCalls = 0;
		const { settled, artifactsDir, commits } = await runInWorktree(id, session, async onRelease => {
			await AgentLifecycleManager.global().release(id);
			await finalizeFinished(id, session, () => {
				hookCalls++;
				return onRelease();
			});
		});

		expect(settled.error).toBeUndefined();
		expect(settled.patchPath).toBe(path.join(artifactsDir, `${id}.patch`));
		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).text()).toBe(WORK_PATCH);
		expect(events).toEqual(["capture", "capture", "cleanup"]);
		expect(commits()).toBe(0);
		expect(hookCalls).toBe(1);
	});

	it("captures what the session's shutdown writes when a release still disposes the session as the run ends", async () => {
		// If this regresses, the run's end removes the worktree while a release of the agent just adopted still
		// disposes its session, and that release, whose hook comes after the run's end, captures nothing: what the
		// session's shutdown wrote in the worktree is in no patch and on no task branch.
		const id = "ReleasedAsRunEnds";
		// Ends the release's dispose of the session, given the worktree its shutdown writes.
		const disposing = Promise.withResolvers<string>();
		const session = agentSession(async () => {
			await Bun.write(path.join(await disposing.promise, "task.txt"), "work\nshutdown\n");
		});
		let releasing: Promise<boolean> | undefined;
		const { settled, artifactsDir, worktree, commits } = await runInWorktree(id, session, async onRelease => {
			await finalizeFinished(id, session, onRelease);
			// The parent's end (an ACP close) releases the agent just adopted, and holds it while it disposes its
			// session.
			releasing = AgentLifecycleManager.global().release(id);
		});
		// The run has returned; the release's dispose, whose shutdown writes the worktree, ends only now, and its hook
		// comes after the run's end.
		disposing.resolve(worktree);
		await releasing;

		expect(settled.error).toBeUndefined();
		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).text()).toBe(`${WORK_PATCH}shutdown\n`);
		expect(events).toEqual(["capture", "capture", "commit", "cleanup"]);
		expect(commits()).toBe(1);
	});

	it("captures a failed run's worktree when a release still disposes the session as the run ends", async () => {
		// If this regresses, the end of a failed run, which captures nothing itself, removes the worktree while a
		// release of the agent just adopted still disposes its session, and that release, whose hook comes after the
		// run's end, captures nothing either: the failed run's work is in no patch and on no task branch, and nothing
		// says so.
		const id = "FailedReleasedAsRunEnds";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		let releasing: Promise<boolean> | undefined;
		const { settled, artifactsDir, commits } = await runInWorktree(
			id,
			session,
			async onRelease => {
				await finalizeFinished(id, session, onRelease);
				// The parent's end (an ACP close) releases the agent just adopted, and holds it while it disposes
				// its session.
				releasing = AgentLifecycleManager.global().release(id);
			},
			{ failed: true },
		);
		expect(events).toEqual([]);
		disposing.resolve();
		await releasing;

		expect(settled.error).toBe("agent failed");
		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).text()).toBe(WORK_PATCH);
		expect(events).toEqual(["capture", "commit", "cleanup"]);
		expect(commits()).toBe(1);
	});

	it("captures a failed run's worktree when a release took its adoption just before the run's end reads it and is still in flight", async () => {
		// If this regresses, a release that takes the agent's adoption just before the run's end reads it (on a worker,
		// each read of the run's end is a round trip to the main thread, which goes on meanwhile) is missed: the run's
		// end finds no adoption, and no release in flight when it asks for one before that read, so it removes the
		// worktree, and that release, whose hook comes after the run's end, captures nothing: the failed run's work is
		// in no patch and on no task branch.
		const id = "ReleasedAsRunEndReadsAdoption";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		const lifecycle = AgentLifecycleManager.global();
		const has = lifecycle.has.bind(lifecycle);
		let releasing: Promise<boolean> | undefined;
		// The parent's end (an ACP close) releases the agent just adopted as the run's end reads its adoption, and holds
		// the release while it disposes the agent's session.
		vi.spyOn(lifecycle, "has").mockImplementation((agentId, expected) => {
			releasing ??= lifecycle.release(agentId);
			return has(agentId, expected);
		});
		const { settled, artifactsDir, commits } = await runInWorktree(
			id,
			session,
			onRelease => finalizeFinished(id, session, onRelease),
			{ failed: true },
		);
		expect(events).toEqual([]);
		disposing.resolve();
		await releasing;

		expect(settled.error).toBe("agent failed");
		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).text()).toBe(WORK_PATCH);
		expect(events).toEqual(["capture", "commit", "cleanup"]);
		expect(commits()).toBe(1);
	});

	it("removes the worktree once a release in flight at the run's end, which calls no hook, is over", async () => {
		// If this regresses, a run whose agent a release ends before the run finalizes (its session still starting, so
		// no adoption and no hook) hands its caller a completion that never settles: the worktree stays, and the
		// caller's removal of its artifacts, or the job manager's disposal of them, waits forever.
		const id = "ReleasedWithoutHook";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		let releasing: Promise<boolean> | undefined;
		const { settled, worktree, handedOn } = await runInWorktree(
			id,
			session,
			async () => {
				// The parent's end releases the agent and holds the release while it disposes the agent's session; the
				// run is cut off and never finalizes, so nothing calls its hook.
				releasing = AgentLifecycleManager.global().release(id);
			},
			{ failed: true },
		);
		expect(events).toEqual([]);
		disposing.resolve();
		await releasing;
		// The regression is a completion that never settles, which only a bound can observe; the removal settles it as
		// soon as the worktree is gone.
		const handedSettled = await Promise.race([handedOn()?.then(() => true), Bun.sleep(1000).then(() => false)]);

		expect(settled.error).toBe("agent failed");
		expect(handedSettled).toBe(true);
		expect(events).toEqual(["cleanup"]);
		await expect(fs.stat(worktree)).rejects.toThrow();
	});

	it("captures a failed run's worktree only once the run's deferred cleanup is done, and returns the result first", async () => {
		// If this regresses, the release of a failed run, asked for before the run's end, captures and removes the
		// worktree while the cleanup the run deferred (its owner jobs, its session's shutdown) may still write it, so
		// what they write is in no patch; or the failed run's result waits for that cleanup.
		const id = "ReleasedWithLateCleanup";
		const session = agentSession(async () => {});
		const lateCleanup = Promise.withResolvers<void>();
		const { settled, artifactsDir, worktree, captures, commits, cleanedUp } = await runInWorktree(
			id,
			session,
			async onRelease => {
				await AgentLifecycleManager.global().release(id);
				await finalizeFinished(id, session, onRelease);
			},
			{ failedWithLateCleanup: lateCleanup.promise },
		);

		expect(settled.error).toBe("agent failed");
		expect(captures()).toBe(0);
		expect(events).toEqual([]);
		// An owner job writes the worktree before the deferred cleanup is done.
		await Bun.write(path.join(worktree, "task.txt"), "work\nlate\n");
		lateCleanup.resolve();
		await cleanedUp;

		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).text()).toBe(`${WORK_PATCH}late\n`);
		expect(events).toEqual(["capture", "commit", "cleanup"]);
		expect(commits()).toBe(1);
	});

	it("removes the caller's artifacts directory only after a failed run's late release is done with it", async () => {
		// If this regresses, a caller that removes its temporary artifacts directory once the run's deferred cleanup
		// settles (as `runStructuredSubagent` does) removes it while the release of the failed run still captures, and
		// the release's patch then creates the directory again, with nothing left to remove it.
		const id = "ReleasedWithLateCleanupUnderCaller";
		const session = agentSession(async () => {});
		const lateCleanup = Promise.withResolvers<void>();
		const { settled, artifactsDir, cleanedUp, handedOn } = await runInWorktree(
			id,
			session,
			async onRelease => {
				await AgentLifecycleManager.global().release(id);
				await finalizeFinished(id, session, onRelease);
			},
			{ failedWithLateCleanup: lateCleanup.promise },
		);
		// The caller starts removing its artifacts as the completion settles; any release still going on then would
		// write into the directory being removed.
		const removed = removeArtifactsAfter(handedOn(), artifactsDir);
		lateCleanup.resolve();
		await Promise.all([removed, cleanedUp]);

		expect(settled.error).toBe("agent failed");
		expect(events).toEqual(["capture", "commit", "cleanup", "artifacts removal"]);
		expect(
			await fs.stat(artifactsDir).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	it("removes the caller's artifacts directory only after a release still disposing the session as a failed run ends is done with it", async () => {
		// If this regresses, a caller that removes its temporary artifacts directory once the run returns and its
		// deferred cleanup settles (as `runStructuredSubagent` does) removes it before the release of the failed run,
		// whose hook comes after the run's end, captures, and the release's patch then creates the directory again,
		// with nothing left to remove it.
		const id = "FailedReleasedAsRunEndsUnderCaller";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		let releasing: Promise<boolean> | undefined;
		const { settled, artifactsDir, handedOn } = await runInWorktree(
			id,
			session,
			async onRelease => {
				await finalizeFinished(id, session, onRelease);
				releasing = AgentLifecycleManager.global().release(id);
			},
			{ failed: true },
		);
		const removed = removeArtifactsAfter(handedOn(), artifactsDir);
		disposing.resolve();
		await Promise.all([removed, releasing]);

		expect(settled.error).toBe("agent failed");
		expect(events).toEqual(["capture", "commit", "cleanup", "artifacts removal"]);
		expect(
			await fs.stat(artifactsDir).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	it("logs the failure of a failed run's late release", async () => {
		// If this regresses, the release of a failed run that goes on after the result fails with no log: only the
		// caller's deferred cleanup awaits it, and takes no notice of its error, so the worktree it retained, which
		// holds the run's changes, is named nowhere.
		const id = "LateReleaseFails";
		const session = agentSession(async () => {});
		const lateCleanup = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn");
		const { handedOn } = await runInWorktree(
			id,
			session,
			async onRelease => {
				await AgentLifecycleManager.global().release(id);
				await finalizeFinished(id, session, onRelease);
			},
			{ failedWithLateCleanup: lateCleanup.promise, blockRootPatch: true },
		);
		lateCleanup.resolve();
		await handedOn();

		expect(
			warn.mock.calls.filter(
				([message, context]) => message === "Deferred cleanup failed" && context?.agentId === id,
			),
		).toEqual([
			[
				"Deferred cleanup failed",
				expect.objectContaining({ resource: "isolation", error: expect.stringContaining("Patch capture failed") }),
			],
		]);
	});

	// If this regresses, the run's error names a retained workspace that could not leave its slot as if it were safe
	// there, though the next isolated run of the agent id removes it: only the log says so.
	it.each([
		{ moves: true, id: "RetainedMovedAside" },
		{ moves: false, id: "RetainedInSlot" },
	])(
		"says in the run's error when the next run of the id removes its retained workspace (moves out: $moves)",
		async ({ moves, id }) => {
			const session = agentSession(async () => {});
			const rename = fs.rename;
			let refused = 0;
			// Every move of the slot aside fails, as a dir another process holds open makes it fail on Windows.
			vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (!moves && String(to).includes(".retained-")) {
					refused++;
					throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${String(from)}'`), {
						code: "EBUSY",
					});
				}
				return rename(from, to);
			});
			// No root patch can be written, so the run keeps its workspace.
			const { settled } = await runInWorktree(id, session, onRelease => finalizeFinished(id, session, onRelease), {
				blockRootPatch: true,
			});
			await AgentLifecycleManager.global().release(id);
			if (!moves && refused === 0)
				throw new Error("UNKNOWN: no move out of the slot was tried, so the case did not arise");

			expect({
				retained: settled.error?.includes("Isolation workspace retained at") ?? false,
				notice:
					settled.error?.includes(
						`It could not be moved out of its slot, so the next isolated run of agent id "${id}" removes it: recover the changes before that run starts.`,
					) ?? false,
			}).toEqual({ retained: true, notice: !moves });
		},
	);

	// If this regresses, a merge-failed error names a retained workspace that could not leave its slot but not that the
	// next run of the id removes it; the control, one that moved aside, says nothing of it.
	it.each([
		{ moves: true, id: "MergeFailedMovedAside" },
		{ moves: false, id: "MergeFailedInSlot" },
	])(
		"says in a merge-failed error that the next run removes a workspace left in its slot (moves out: $moves)",
		async ({ moves, id }) => {
			const session = agentSession(async () => {});
			const rename = fs.rename;
			let refused = 0;
			vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (!moves && String(to).includes(".retained-")) {
					refused++;
					throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${String(from)}'`), {
						code: "EBUSY",
					});
				}
				return rename(from, to);
			});
			const { settled } = await runInWorktree(id, session, onRelease => finalizeFinished(id, session, onRelease), {
				mergeMode: "branch",
				commitError: new Error("task branch conflict"),
				blockRootPatch: true,
			});
			await AgentLifecycleManager.global().release(id);
			if (!moves && refused === 0) throw new Error("UNKNOWN: no move out of the slot was tried");
			expect({
				mergeFailed: settled.error?.startsWith("Merge failed: task branch conflict") ?? false,
				retained: settled.error?.includes("Isolation workspace retained at") ?? false,
				notice:
					settled.error?.includes(
						`It could not be moved out of its slot, so the next isolated run of agent id "${id}" removes it: recover the changes before that run starts.`,
					) ?? false,
			}).toEqual({ mergeFailed: true, retained: true, notice: !moves });
		},
	);

	it("keeps a branch-mode run's root patch, named in the agent's history, when a kill's release still disposes the session as the run ends", async () => {
		// If this regresses, a branch-mode agent killed as its run ends leaves no `<id>.patch`: the kill's release finds
		// the worktree unchanged since the run's end and writes none, so its history names no patch, and the Agent Hub
		// shows none.
		const id = "KilledAfterBranchRunEnd";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		let killing: Promise<boolean> | undefined;
		const { artifactsDir } = await runInWorktree(
			id,
			session,
			async onRelease => {
				await finalizeFinished(id, session, onRelease);
				// An Agent Hub kill releases the agent just adopted, keeps its row, and holds the release while it
				// disposes the agent's session.
				killing = AgentLifecycleManager.global().release(id, undefined, { tombstone: true });
			},
			{ mergeMode: "branch" },
		);
		disposing.resolve();
		await killing;

		const patchPath = path.join(artifactsDir, `${id}.patch`);
		expect(await Bun.file(patchPath).text()).toBe(WORK_PATCH);
		expect(AgentRegistry.global().get(id)?.history?.patchPath).toBe(patchPath);
		expect(events).toEqual(["capture", "commit", "capture", "cleanup"]);
		AgentRegistry.global().unregister(id);
	});
});

describe("isolated agent released after its run returned", () => {
	it("leaves the run-end patch files as written when the released workspace is unchanged", async () => {
		// If this regresses, the release of an unchanged workspace rewrites the run's `<id>.patch` and nested patch
		// files while the parent may still be reading them to merge, so the parent can read a truncated patch.
		const id = "ReleasedUnchanged";
		const session = agentSession(async () => {});
		const { settled, artifactsDir, commits } = await runInWorktree(id, session, onRelease =>
			finalizeFinished(id, session, onRelease),
		);
		const patchFiles = [path.join(artifactsDir, `${id}.patch`), ...(settled.nestedPatchPaths ?? [])];
		expect(patchFiles).toHaveLength(2);
		// Stands for what the run-end capture wrote: any write by the release replaces it.
		for (const file of patchFiles) await Bun.write(file, "as the run-end capture wrote it\n");

		await AgentLifecycleManager.global().release(id);

		for (const file of patchFiles) expect(await Bun.file(file).text()).toBe("as the run-end capture wrote it\n");
		expect(events).toEqual(["capture", "capture", "cleanup"]);
		expect(commits()).toBe(0);
	});

	it("leaves the patch files of a failed run-end branch commit as written when the released workspace is unchanged", async () => {
		// If this regresses, a branch-mode run whose task-branch commit failed hands its parent `<id>.patch` (its error
		// names it), and the release of the unchanged workspace rewrites that patch while the parent may be reading it
		// and tries the failed commit again.
		const id = "ReleasedAfterFailedCommit";
		const session = agentSession(async () => {});
		const { settled, artifactsDir, commits } = await runInWorktree(
			id,
			session,
			onRelease => finalizeFinished(id, session, onRelease),
			{ mergeMode: "branch", commitError: new Error("task branch conflict") },
		);
		expect(settled.error).toContain("Merge failed: task branch conflict");
		expect(settled.patchPath).toBe(path.join(artifactsDir, `${id}.patch`));
		const patchFiles = [path.join(artifactsDir, `${id}.patch`), ...(settled.nestedPatchPaths ?? [])];
		expect(patchFiles).toHaveLength(2);
		// Stands for what the run-end capture wrote: any write by the release replaces it.
		for (const file of patchFiles) await Bun.write(file, "as the run-end capture wrote it\n");

		await AgentLifecycleManager.global().release(id);

		for (const file of patchFiles) expect(await Bun.file(file).text()).toBe("as the run-end capture wrote it\n");
		expect(events).toEqual(["capture", "commit", "capture", "capture", "cleanup"]);
		expect(commits()).toBe(1);
	});

	it("writes a branch-mode run's root patch as the run ends and names it in the agent's history", async () => {
		// If this regresses, a successful branch-mode run leaves no `<id>.patch`, and its release, which finds the
		// worktree unchanged since the run's end, writes none either: the agent's history names no patch, so the Agent
		// Hub shows none for it, and once its merged task branch is deleted no diff of its work is left on disk.
		const id = "BranchRunEndPatch";
		const session = agentSession(async () => {});
		const { artifactsDir } = await runInWorktree(id, session, onRelease => finalizeFinished(id, session, onRelease), {
			mergeMode: "branch",
		});

		const patchPath = path.join(artifactsDir, `${id}.patch`);
		expect(await Bun.file(patchPath).text()).toBe(WORK_PATCH);
		expect(AgentRegistry.global().get(id)?.history?.patchPath).toBe(patchPath);
		await AgentLifecycleManager.global().release(id);
	});

	it("hands its parent the same branch-mode result whether or not the run could write its root patch", async () => {
		// If this regresses, the root patch a successful branch-mode run writes as the agent's record changes what its
		// parent gets: the result names it, so the parent's merge, its task summary or the task's rendering differ from
		// a run whose result names no root patch, and from a run whose root patch could not be written.
		const id = "BranchRootPatchRecord";
		for (const blockRootPatch of [false, true]) {
			const session = agentSession(async () => {});
			const { settled, artifactsDir } = await runInWorktree(
				id,
				session,
				onRelease => finalizeFinished(id, session, onRelease),
				{ mergeMode: "branch", blockRootPatch },
			);

			const rootPatch = await Bun.file(path.join(artifactsDir, `${id}.patch`))
				.text()
				.catch(() => undefined);
			expect(rootPatch).toBe(blockRootPatch ? undefined : WORK_PATCH);
			expect(settled).toEqual({
				...result(id),
				isolated: true,
				branchName: `omp/task/${id}`,
				branchBaseSha: "base",
				nestedPatches: [{ relativePath: "vendor/lib", patch: NESTED_PATCH }],
				nestedPatchPaths: [path.join(artifactsDir, `${id}.nested-0-vendor_lib.patch`)],
			});
			await AgentLifecycleManager.global().release(id);
		}
	});

	it("leaves no partial root patch when a branch-mode run's root patch write fails partway", async () => {
		// If this regresses, a root patch write that fails once it has created or truncated `<id>.patch` (a full disk)
		// leaves a truncated patch, which the Agent Hub and a later scan of the artifacts take for the agent's patch.
		const id = "BranchRootPatchPartial";
		const write = Bun.write.bind(Bun);
		vi.spyOn(Bun, "write").mockImplementation(((destination: unknown, ...rest: unknown[]) => {
			if (typeof destination !== "string" || path.basename(destination) !== `${id}.patch`) {
				return (write as (...args: unknown[]) => Promise<number>)(destination, ...rest);
			}
			return write(destination, "diff --git a/ta").then(() => {
				throw new Error("ENOSPC: no space left on device, write");
			});
		}) as typeof Bun.write);
		const session = agentSession(async () => {});
		const { artifactsDir } = await runInWorktree(id, session, onRelease => finalizeFinished(id, session, onRelease), {
			mergeMode: "branch",
		});

		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).exists()).toBe(false);
		expect(AgentRegistry.global().get(id)?.history?.patchPath).toBeUndefined();
		await AgentLifecycleManager.global().release(id);
	});

	it("leaves the patch files of a branch-mode run as written when the released workspace is unchanged", async () => {
		// If this regresses, the release of an unchanged branch-mode workspace rewrites the `<id>.patch` and nested
		// patch files its run's end wrote, which the parent's summary names when its merge fails, and removes them all
		// when one write fails.
		const id = "ReleasedBranchUnchanged";
		const session = agentSession(async () => {});
		const { settled, artifactsDir, commits } = await runInWorktree(
			id,
			session,
			onRelease => finalizeFinished(id, session, onRelease),
			{ mergeMode: "branch" },
		);
		const patchFiles = [path.join(artifactsDir, `${id}.patch`), ...(settled.nestedPatchPaths ?? [])];
		expect(patchFiles).toHaveLength(2);
		// Stands for what the run-end capture wrote: any write by the release replaces it.
		for (const file of patchFiles) await Bun.write(file, "as the run-end capture wrote it\n");

		await AgentLifecycleManager.global().release(id);

		for (const file of patchFiles) expect(await Bun.file(file).text()).toBe("as the run-end capture wrote it\n");
		expect(events).toEqual(["capture", "commit", "capture", "cleanup"]);
		expect(commits()).toBe(1);
	});

	it("writes the new patch and commits a task branch when the released workspace has follow-up work", async () => {
		// If this regresses, work the agent did in its worktree after the run's end is lost when it is released: no
		// patch file holds it and no task branch carries it.
		const id = "ReleasedAfterFollowUp";
		const session = agentSession(async () => {});
		const { artifactsDir, worktree, commits } = await runInWorktree(id, session, onRelease =>
			finalizeFinished(id, session, onRelease),
		);
		await Bun.write(path.join(worktree, "task.txt"), "work\nfollow-up\n");

		await AgentLifecycleManager.global().release(id);

		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).text()).toBe(`${WORK_PATCH}follow-up\n`);
		expect(events).toEqual(["capture", "capture", "commit", "cleanup"]);
		expect(commits()).toBe(1);
	});

	it("lets a release hook called after the run's end took the cleanup over only wait for that cleanup", async () => {
		// If this regresses, a release hook called after the run's end found no release asked for or in flight and no
		// adoption, and took the cleanup over (the hook must allow for that end having released the worktree itself),
		// captures the worktree that cleanup removes: it writes a patch and commits a task branch of a half-removed
		// worktree, or reports a false capture failure and leaves the workspace retained.
		const id = "HookAfterRunEndCleanup";
		const session = agentSession(async () => {});
		const lateCleanup = Promise.withResolvers<void>();
		const handedHook = Promise.withResolvers<() => Promise<void>>();
		const { settled, artifactsDir, captures, commits } = await runInWorktree(
			id,
			session,
			async onRelease => {
				// The run neither adopts the agent nor calls its hook: its end takes the cleanup over, after the
				// cleanup it deferred.
				handedHook.resolve(onRelease);
			},
			{ failedWithLateCleanup: lateCleanup.promise },
		);
		const hook = await handedHook.promise;
		const hooked = hook().then(() => void events.push("hook resolved"));
		lateCleanup.resolve();
		await hooked;

		expect(settled.error).toBe("agent failed");
		expect(events).toEqual(["cleanup", "hook resolved"]);
		expect(captures()).toBe(0);
		expect(commits()).toBe(0);
		expect(await Bun.file(path.join(artifactsDir, `${id}.patch`)).exists()).toBe(false);
		AgentRegistry.global().unregister(id);
	});
});

/** A Git repository at `dir`, on `main`, with one commit of `lesson.txt`; returns that commit. */
async function initRepository(dir: string): Promise<string> {
	const gitDir = path.join(dir, ".git");
	await fs.mkdir(path.join(gitDir, "objects"), { recursive: true });
	await fs.mkdir(path.join(gitDir, "refs", "heads"), { recursive: true });
	await Bun.write(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
	await Bun.write(
		path.join(gitDir, "config"),
		[
			"[core]",
			"\trepositoryformatversion = 0",
			"\tfilemode = true",
			"\tbare = false",
			"\tautocrlf = false",
			"\thooksPath = /dev/null",
			"[commit]",
			"\tgpgsign = false",
			"[user]",
			"\tname = Test",
			"\temail = test@example.com",
			"",
		].join("\n"),
	);
	await Bun.write(path.join(dir, "lesson.txt"), "before\n");
	const repo = vcs.requireGit(dir);
	await repo.stageFiles(["lesson.txt"]);
	return repo.commitCreate("initial", { author: { name: "Test", email: "test@example.com" } });
}

describe("a refused same-id launch in an isolated run leaves the owner's workspace, patches, task branch and record as they were", () => {
	// If this regresses, a launch refused because a live agent already owns its id deletes and rebuilds that agent's
	// isolated workspace (its uncommitted work is lost), writes over its output files, patches or task branch, marks
	// its row failed, closes its MCP tool view, or keeps a claim on its session after it lets the session go.
	const OWNER_ID = "IsolatedOwner";
	/** The id of the owner's session, in its transcript's header: its lease, its MCP view. */
	const OWNER_SESSION_ID = "owner-session";
	const LAZY_LOADER_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "lazy-loader-mcp.ts");
	const MOCK_API_SOURCE = "test/isolation-release-refused-launch";
	const ENV_KEYS = [
		"HOME",
		"PI_CODING_AGENT_DIR",
		"OMP_PROFILE",
		"PI_PROFILE",
		"OMP_WORKTREE_DIR",
		"PI_TEST_SESSION_OWNERS_DIR",
	] as const;
	let savedEnv: Record<string, string | undefined> = {};
	let temp: TempDir;
	/** Where this test's file-storage ownership leases keep their lock files. */
	let ownersDir: string;
	/** Each case's own resources, each added as it is taken; teardown releases them newest first, each on its own. */
	const cleanups = new Cleanups();

	function restoreEnvValue(key: string, value: string | undefined): void {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
			return;
		}
		process.env[key] = value;
		Bun.env[key] = value;
	}

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		temp = await TempDir.create("@omp-refused-isolated-launch-");
		// The scratch dir is the home: project discovery walks up from the checkout and stops at os.homedir().
		restoreEnvValue("HOME", temp.path());
		vi.spyOn(os, "homedir").mockReturnValue(temp.path());
		setAgentDir(temp.join(".omp", "agent"));
		restoreEnvValue("OMP_WORKTREE_DIR", temp.join("wt"));
		ownersDir = temp.join("session-owners");
		restoreEnvValue("PI_TEST_SESSION_OWNERS_DIR", ownersDir);
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
	}, 15_000);

	afterEach(
		() =>
			runEach([
				() => cleanups.run(),
				() => AgentLifecycleManager.global().dispose(),
				() => AgentLifecycleManager.resetGlobalForTests(),
				() => AgentRegistry.resetGlobalForTests(),
				() => unregisterCustomApis(MOCK_API_SOURCE),
				() => vi.restoreAllMocks(),
				() => {
					for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
					__resetDirsFromEnvForTests();
				},
				// The launch opened agent.db and models.db under the scratch home.
				() => AgentStorage.close(),
				() => closeModelCache(),
				() => temp.remove(),
			]),
		60_000,
	);

	/**
	 * An isolated launch of `agentId` (default `OWNER_ID`) in `repoRoot` on the mock models, through the isolation runner;
	 * `overrides` replace fields of the run's options, and `openWorkspace` (default the native workspace) opens its
	 * workspace.
	 */
	function launchIsolated(args: {
		agentId?: string;
		repoRoot: string;
		artifactsDir: string;
		mergeMode: "patch" | "branch";
		authStorage: AuthStorage;
		modelRegistry: ModelRegistry;
		sessionStorage?: SessionStorage;
		mcpManager?: MCPManager;
		eventBus?: EventBus;
		subagentEventBus?: EventBus;
		keepAlive?: boolean;
		signal?: AbortSignal;
		/** `false`: the run's result is its last reply, with no `yield` asked of it. */
		structured?: boolean;
		overrides?: Partial<executorModule.ExecutorOptions>;
		openWorkspace?: OpenWorkspace;
	}): Promise<SingleResult> {
		const id = args.agentId ?? OWNER_ID;
		return runIsolatedSubprocess({
			baseOptions: {
				cwd: args.repoRoot,
				artifactsDir: args.artifactsDir,
				agent: {
					name: "task",
					description: "Task agent",
					systemPrompt: "test",
					tools: ["read"],
					source: "bundled",
				},
				task: "The launch's task",
				assignment: "The launch's assignment",
				index: 1,
				id,
				parentToolCallId: "launch-call",
				modelOverride: "mock/mock-model",
				authStorage: args.authStorage,
				modelRegistry: args.modelRegistry,
				settings: launchSettings(),
				sessionStorage: args.sessionStorage,
				enableLsp: false,
				enableMCP: args.mcpManager !== undefined,
				mcpManager: args.mcpManager,
				enableIrc: false,
				keepAlive: args.keepAlive,
				signal: args.signal,
				structured: args.structured,
				eventBus: args.eventBus,
				subagentEventBus: args.subagentEventBus,
				...args.overrides,
			},
			context: { repoRoot: args.repoRoot },
			openWorkspace: args.openWorkspace ?? nativeWorkspace(undefined),
			agentId: id,
			mergeMode: args.mergeMode,
			artifactsDir: args.artifactsDir,
			buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
		});
	}

	for (const mergeMode of ["patch", "branch"] as const) {
		for (const backend of LAUNCH_STORAGES) {
			it.skipIf(!backend.url)(
				`in ${mergeMode} mode (${backend.name} storage)`,
				async () => {
					const repoRoot = temp.join("main");
					await fs.mkdir(repoRoot, { recursive: true });
					const base = await initRepository(repoRoot);
					const repo = vcs.requireGit(repoRoot);
					const taskBranch = `omp/task/${OWNER_ID}`;
					await repo.createBranch(taskBranch, base, false);
					// The owner's workspace, open at its slot, holds work the owner has not committed.
					const ownerWorkspace = await worktreeModule.ensureIsolation(repoRoot, OWNER_ID);
					// Torn down with whatever a launch left in its place.
					cleanups.add(() => worktreeModule.cleanupIsolation(ownerWorkspace));
					await Bun.write(path.join(ownerWorkspace.mergedDir, "lesson.txt"), "after\n");
					await Bun.write(
						path.join(ownerWorkspace.mergedDir, "owner-work.txt"),
						"The owner's uncommitted work.\n",
					);
					const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, OWNER_ID);
					const leg = await openStorageLeg(backend, ownersDir, OWNER_SESSION_ID);
					cleanups.add(() => leg.close());
					const heldClaims = recordClaims(leg.storage, temp.path());
					// Beside it: the owner's transcript, in the storage the launch shares; its output, sidecar, root
					// patch and one nested patch on disk, each with known bytes.
					const artifactsDir = temp.join("artifacts");
					await fs.mkdir(artifactsDir, { recursive: true });
					const artifact = (suffix: string) => path.join(artifactsDir, `${OWNER_ID}.${suffix}`);
					const header = {
						type: "session",
						version: 3,
						id: OWNER_SESSION_ID,
						timestamp: "2026-01-01T00:00:00.000Z",
						cwd: ownerWorkspace.mergedDir,
					};
					await leg.storage.writeText(artifact("jsonl"), `${JSON.stringify(header)}\n`);
					await leg.storage.drain();
					await Bun.write(artifact("md"), "The owner's report.\n");
					await Bun.write(artifact("json"), '{\n  "owner": true\n}\n');
					await Bun.write(artifact("patch"), "diff --git a/lesson.txt b/lesson.txt\n-before\n+after\n");
					await Bun.write(artifact("nested-0-vendor_lib.patch"), "diff --git a/lib.txt b/lib.txt\n-old\n+new\n");
					// The owner holds its session's claim as the journal's writer, as a session that has written its
					// transcript does, and hears when the claim is lost.
					let ownerClaimLost = 0;
					const ownerClaim = {
						writer: true,
						onLost: () => {
							ownerClaimLost++;
						},
					};
					const releaseOwnerClaim = leg.storage.acquireSessionClaim
						? await leg.storage.acquireSessionClaim(OWNER_SESSION_ID, artifact("jsonl"), ownerClaim)
						: (leg.storage.claimSession?.(OWNER_SESSION_ID, artifact("jsonl"), ownerClaim) ?? null);
					if (!releaseOwnerClaim) throw new Error("The owner could not claim its session.");
					cleanups.add(releaseOwnerClaim);
					// The owner is live and kept alive: a session is attached, and the lifecycle holds it, so its
					// workspace stays.
					const registry = AgentRegistry.global();
					const owner = registry.register({
						id: OWNER_ID,
						displayName: "task",
						kind: "sub",
						session: { ...createSessionDefaults() } as unknown as AgentSession,
						sessionFile: artifact("jsonl"),
						status: "idle",
						history: {
							agent: "task",
							outputPath: artifact("md"),
							patchPath: artifact("patch"),
							branchName: taskBranch,
							nestedPatchPaths: [artifact("nested-0-vendor_lib.patch")],
						},
					});
					AgentLifecycleManager.global().adopt(OWNER_ID, { idleTtlMs: 0 }, owner);
					// The owner's MCP view, opened from the owning session's: the owner's own call gives it alpha's
					// tool, and the owning session's own call then loads beta's tool, which the owner's view never sees.
					const mcpManager = new MCPManager(repoRoot);
					cleanups.add(() => mcpManager.disconnectAll());
					const lazyLoader: MCPStdioServerConfig = {
						type: "stdio",
						command: process.execPath,
						args: [LAZY_LOADER_FIXTURE],
					};
					// No startup deadline: a server still starting would leave its loader out.
					await mcpManager.connectServers({ alpha: lazyLoader, beta: lazyLoader }, {}, undefined, 0);
					const ownerView = executorModule.followMCPTools(mcpManager, { scope: OWNER_SESSION_ID });
					cleanups.add(() => ownerView.dispose());
					await callLoader(mcpManager, "alpha", OWNER_SESSION_ID);
					await callLoader(mcpManager, "beta");
					const authStorage = createInMemoryAuthStorage();
					cleanups.add(() => authStorage.close());
					const modelRegistry = mockModels(authStorage);
					/** Each resource keyed by the owner's id or its session's. */
					const resources = async () => ({
						workspace: await treeEntries(workspaceDir),
						// The marker's bytes do not tell a rewrite with the same owner from the marker the owner wrote.
						marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
						// The owner's files alone are in the artifacts directory before the launch.
						artifacts: await treeEntries(artifactsDir),
						stored: await storedEntries(leg.storage, artifactsDir),
						taskBranch: await repo.resolveRef(`refs/heads/${taskBranch}`),
						record: recordOf(registry.get(OWNER_ID)),
						lease: await leg.lease(),
						claims: heldClaims(),
						ownerClaimLost,
						mcpView: mcpViewOf(mcpManager, OWNER_SESSION_ID),
					});

					const eventBus = new EventBus();
					const subagentEventBus = new EventBus();
					const before = await resources();
					const registryEvents: string[] = [];
					cleanups.add(
						registry.onChange(event => {
							if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
						}),
					);
					const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });

					const launched = await launchIsolated({
						repoRoot,
						artifactsDir,
						mergeMode,
						authStorage,
						modelRegistry,
						sessionStorage: leg.storage,
						mcpManager,
						eventBus,
						subagentEventBus,
					});

					expect(launched.exitCode).toBe(1);
					expect(launched.error).toContain(`Agent "${OWNER_ID}" is already owned by another session generation.`);
					const after = await resources();
					const frames = framesUnder(OWNER_ID);
					// Once the owner lets its claim go, nothing holds the session: the refused launch kept no claim on it.
					releaseOwnerClaim();
					await leg.storage.drain();
					const held = leg.held;
					const released = { claims: heldClaims(), ...(held ? { held: await held() } : {}) };
					// Each resource keyed by the id, after the refused launch, against the same resource before it.
					expect({ outputPath: launched.outputPath, ...after, registryEvents, frames, released }).toEqual({
						outputPath: undefined,
						...before,
						registryEvents: [],
						frames: [],
						released: { claims: [], ...(held ? { held: false } : {}) },
					});
				},
				90_000,
			);
		}
	}

	for (const mergeMode of ["patch", "branch"] as const) {
		for (const backend of LAUNCH_STORAGES) {
			it.skipIf(!backend.url)(
				`when the owner is parked with no session and revivable, and leaves it revivable, in ${mergeMode} mode (${backend.name} storage)`,
				async () => {
					// If this regresses, an isolated launch of an id whose owner its idle TTL parked (no session, its
					// reviver and workspace kept) opens the id's workspace slot over the owner's checkout, so the owner's
					// uncommitted work is lost and a revived owner runs in a rebuilt workspace, or keeps the id reserved,
					// so every later launch of it is refused.
					const repoRoot = temp.join("main");
					await fs.mkdir(repoRoot, { recursive: true });
					const base = await initRepository(repoRoot);
					const repo = vcs.requireGit(repoRoot);
					const taskBranch = `omp/task/${OWNER_ID}`;
					await repo.createBranch(taskBranch, base, false);
					// The owner's workspace, left open at its slot while it is parked, holds work it has not committed.
					const ownerWorkspace = await worktreeModule.ensureIsolation(repoRoot, OWNER_ID);
					// Torn down with whatever a launch left in its place.
					cleanups.add(() => worktreeModule.cleanupIsolation(ownerWorkspace));
					await Bun.write(path.join(ownerWorkspace.mergedDir, "lesson.txt"), "after\n");
					await Bun.write(
						path.join(ownerWorkspace.mergedDir, "owner-work.txt"),
						"The owner's uncommitted work.\n",
					);
					const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, OWNER_ID);
					const leg = await openStorageLeg(backend, ownersDir, OWNER_SESSION_ID);
					cleanups.add(() => leg.close());
					const heldClaims = recordClaims(leg.storage, temp.path());
					// Beside it: the owner's transcript, in the storage the launch shares; its output, sidecar, root
					// patch and one nested patch on disk, each with known bytes.
					const artifactsDir = temp.join("artifacts");
					await fs.mkdir(artifactsDir, { recursive: true });
					const artifact = (suffix: string) => path.join(artifactsDir, `${OWNER_ID}.${suffix}`);
					const header = {
						type: "session",
						version: 3,
						id: OWNER_SESSION_ID,
						timestamp: "2026-01-01T00:00:00.000Z",
						cwd: ownerWorkspace.mergedDir,
					};
					await leg.storage.writeText(artifact("jsonl"), `${JSON.stringify(header)}\n`);
					await leg.storage.drain();
					await Bun.write(artifact("md"), "The owner's report.\n");
					await Bun.write(artifact("json"), '{\n  "owner": true\n}\n');
					await Bun.write(artifact("patch"), "diff --git a/lesson.txt b/lesson.txt\n-before\n+after\n");
					await Bun.write(artifact("nested-0-vendor_lib.patch"), "diff --git a/lib.txt b/lib.txt\n-old\n+new\n");
					const { owner, reviver } = await parkRevivableOwner(
						cleanups,
						{
							id: OWNER_ID,
							displayName: "task",
							kind: "sub",
							sessionFile: artifact("jsonl"),
							history: {
								agent: "task",
								outputPath: artifact("md"),
								patchPath: artifact("patch"),
								branchName: taskBranch,
								nestedPatchPaths: [artifact("nested-0-vendor_lib.patch")],
							},
						},
						{ isolated: true },
					);
					const registry = AgentRegistry.global();
					const lifecycle = AgentLifecycleManager.global();
					const tokenOf = recordReservations(registry);
					const authStorage = createInMemoryAuthStorage();
					cleanups.add(() => authStorage.close());
					const modelRegistry = mockModels(authStorage);
					/** Each resource keyed by the owner's id or its session's, and what keeps the owner revivable. */
					const resources = async () => ({
						workspace: await treeEntries(workspaceDir),
						// The marker's bytes do not tell a rewrite with the same owner from the marker the owner wrote.
						marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
						// The owner's files alone are in the artifacts directory before the launch.
						artifacts: await treeEntries(artifactsDir),
						stored: await storedEntries(leg.storage, artifactsDir),
						taskBranch: await repo.resolveRef(`refs/heads/${taskBranch}`),
						record: recordOf(registry.get(OWNER_ID)),
						lease: await leg.lease(),
						claims: heldClaims(),
						adopted: lifecycle.has(OWNER_ID, owner),
						reviver: { revived: reviver.revived.length, dropped: reviver.dropped },
					});

					const eventBus = new EventBus();
					const subagentEventBus = new EventBus();
					const before = await resources();
					const registryEvents: string[] = [];
					cleanups.add(
						registry.onChange(event => {
							if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
						}),
					);
					const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });
					const opened: string[] = [];
					const native = nativeWorkspace(undefined);

					const launched = await launchIsolated({
						repoRoot,
						artifactsDir,
						mergeMode,
						authStorage,
						modelRegistry,
						sessionStorage: leg.storage,
						eventBus,
						subagentEventBus,
						openWorkspace: (root, agentId) => {
							opened.push(agentId);
							return native(root, agentId);
						},
					});

					const after = await resources();
					const eventsAfter = [...registryEvents];
					const frames = framesUnder(OWNER_ID);
					const reservation = {
						// The launch held the id's reservation when it was refused.
						reserved: tokenOf(OWNER_ID) !== undefined,
						heldAfterRun: holdsReservation(registry, OWNER_ID, tokenOf(OWNER_ID)),
					};
					const again = registry.reserveLaunch(OWNER_ID);
					if (again !== undefined) registry.releaseLaunch(OWNER_ID, again);
					// Asked for, the owner revives through the reviver it kept.
					const revived = await lifecycle.ensureLive(OWNER_ID);
					// Each resource keyed by the id, after the refused launch, against the same resource before it.
					expect({
						exitCode: launched.exitCode,
						error: launched.error,
						outputPath: launched.outputPath,
						opened,
						...after,
						registryEvents: eventsAfter,
						frames,
						reservation: { ...reservation, reservable: again !== undefined },
						revive: {
							session: revived === reviver.session,
							asked: reviver.revived.map(ref => ref === owner),
							attached: owner.session === reviver.session,
							status: owner.status,
						},
					}).toEqual({
						exitCode: 1,
						error: `Error: Agent "${OWNER_ID}" is already owned by another session generation.`,
						outputPath: undefined,
						// Refused before it opened a workspace.
						opened: [],
						...before,
						registryEvents: [],
						frames: [],
						reservation: { reserved: true, heldAfterRun: false, reservable: true },
						revive: { session: true, asked: [true], attached: true, status: "idle" },
					});
				},
				90_000,
			);
		}
	}

	it("while an isolated launch of the same id is still on its way to registering it", async () => {
		const repoRoot = temp.join("main");
		await fs.mkdir(repoRoot, { recursive: true });
		await initRepository(repoRoot);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, OWNER_ID);
		const authStorage = createInMemoryAuthStorage();
		cleanups.add(() => authStorage.close());
		const modelRegistry = mockModels(authStorage);
		const firstAtRegistration = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		// The first launch stops where its session would register the id, past its workspace and its transcript;
		// every later session is created as usual.
		const createAgentSession = sdkModule.createAgentSession;
		let sessions = 0;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			if (sessions++ === 0) {
				firstAtRegistration.resolve();
				await releaseFirst.promise;
			}
			return createAgentSession(options);
		});
		const launch = () =>
			launchIsolated({ repoRoot, artifactsDir, mergeMode: "patch", authStorage, modelRegistry, keepAlive: false });
		const first = launch();
		cleanups.add(async () => {
			releaseFirst.resolve();
			await first;
		});
		await firstAtRegistration.promise;
		// What the first launch has made so far: its workspace with its owner marker, and its transcript.
		const firstLaunchLeft = async () => ({
			workspace: await treeEntries(workspaceDir),
			marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
			artifacts: await treeEntries(artifactsDir),
		});
		const before = await firstLaunchLeft();

		const second = await launch();

		expect({
			second: {
				exitCode: second.exitCode,
				refused: second.error?.includes(`Agent "${OWNER_ID}" is already owned by another session generation.`),
			},
			...(await firstLaunchLeft()),
		}).toEqual({ second: { exitCode: 1, refused: true }, ...before });
	}, 90_000);

	it("while an isolated launch of the same id on another thread is still on its way to registering it", async () => {
		// A main-thread parent's task call may name its child `HomedParent.Child`, the id the parent `HomedParent`,
		// homed on a worker, gives its child `Child`: the two launches share the id's workspace slot.
		const id = "HomedParent.Child";
		const repoRoot = temp.join("main");
		await fs.mkdir(repoRoot, { recursive: true });
		await initRepository(repoRoot);
		const artifactsDir = temp.join("artifacts");
		// The worker-homed parent's children keep their files in that parent's own artifacts directory.
		const homedParentArtifactsDir = path.join(artifactsDir, "HomedParent");
		await fs.mkdir(homedParentArtifactsDir, { recursive: true });
		const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, id);
		const registry = AgentRegistry.global();
		const homedParent = await startHomedParentWorker(cleanups);
		expect(await homedParent.slotOf(repoRoot, id)).toBe(workspaceDir);
		const authStorage = createInMemoryAuthStorage();
		cleanups.add(() => authStorage.close());
		const modelRegistry = mockModels(authStorage);
		const firstAtRegistration = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		// The main-thread launch stops where its session would register the id, past its id check, its workspace and
		// its transcript; every later session is created as usual.
		const createAgentSession = sdkModule.createAgentSession;
		let sessions = 0;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			if (sessions++ === 0) {
				firstAtRegistration.resolve();
				await releaseFirst.promise;
			}
			return createAgentSession(options);
		});
		const first = launchIsolated({
			agentId: id,
			repoRoot,
			artifactsDir,
			mergeMode: "patch",
			authStorage,
			modelRegistry,
			keepAlive: false,
		});
		cleanups.add(async () => {
			releaseFirst.resolve();
			await first;
		});
		await firstAtRegistration.promise;
		// What the main-thread launch has made so far: its workspace with its owner marker, and its transcript.
		const firstLaunchLeft = async () => ({
			workspace: await treeEntries(workspaceDir),
			marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
			artifacts: await treeEntries(artifactsDir),
			record: recordOf(registry.get(id)),
		});
		const before = await firstLaunchLeft();

		const second = await homedParent.launchIsolated({ agentId: id, repoRoot, artifactsDir: homedParentArtifactsDir });

		expect({
			second: {
				exitCode: second.exitCode,
				refused: second.error?.includes(`Agent "${id}" is already owned by another session generation.`),
				openedWorkspace: second.openedWorkspace,
			},
			...(await firstLaunchLeft()),
		}).toEqual({ second: { exitCode: 1, refused: true, openedWorkspace: false }, ...before });
	}, 120_000);

	it("reports a launch cancelled before it started as cancelled, though another launch holds its id", async () => {
		const repoRoot = temp.join("main");
		await fs.mkdir(repoRoot, { recursive: true });
		await initRepository(repoRoot);
		const authStorage = createInMemoryAuthStorage();
		cleanups.add(() => authStorage.close());
		const modelRegistry = mockModels(authStorage);
		const id = "IsolatedReservedPreCancelled";
		const registry = AgentRegistry.global();
		const reservation = registry.reserveLaunch(id);
		if (reservation === undefined) throw new Error("UNKNOWN: another launch already reserved the row's id");
		cleanups.add(() => {
			registry.releaseLaunch(id, reservation);
		});
		let opened = 0;
		const openWorkspace: OpenWorkspace = async () => {
			opened++;
			throw new Error("the row opens no workspace");
		};
		const launch = (signal?: AbortSignal) =>
			launchIsolated({
				agentId: id,
				repoRoot,
				artifactsDir: temp.join("artifacts"),
				mergeMode: "patch",
				authStorage,
				modelRegistry,
				signal,
				keepAlive: false,
				openWorkspace,
			});
		// The control: a launch nobody cancelled is refused for the id.
		const refused = await launch();
		expect({ error: refused.error, aborted: Boolean(refused.aborted) }).toEqual({
			error: expect.stringContaining("already owned by another session generation"),
			aborted: false,
		});
		const cancelled = await launch(AbortSignal.abort("caller cancelled"));
		expect({
			opened,
			stillReserved: registry.reserveLaunch(id) === undefined,
			aborted: Boolean(cancelled.aborted),
			abortReason: formatTaskResultSummary(cancelled, { totalDurationMs: 0 }).match(
				/<abort-reason>(.*)<\/abort-reason>/,
			)?.[1],
		}).toEqual({ opened: 0, stillReserved: true, aborted: true, abortReason: "Cancelled before start" });
	});

	/** Each way an isolated launch of a free id ends, and what its result and registrations show. */
	const releasePaths: ReadonlyArray<{
		name: string;
		agentId: string;
		makeHandler?: () => MockHandler;
		throwBeforeRegister?: boolean;
		firstSignal?: () => AbortSignal;
		expectFirst: (first: SingleResult, registered: string[]) => void | Promise<void>;
	}> = [
		{
			name: "success",
			agentId: "IsolatedReleaseSuccess",
			expectFirst: (first, registered) => {
				expect({
					exitCode: first.exitCode,
					aborted: Boolean(first.aborted),
					error: first.error,
					registered,
				}).toEqual({ exitCode: 0, aborted: false, error: undefined, registered: ["IsolatedReleaseSuccess"] });
			},
		},
		{
			name: "failure after registration",
			agentId: "IsolatedReleaseFailure",
			makeHandler: () => {
				let modelCalls = 0;
				return () =>
					modelCalls++ === 0
						? { throw: "provider error after registration" }
						: { content: ["The launch's reply."] };
			},
			expectFirst: (first, registered) => {
				expect(first.exitCode).toBe(1);
				expect(Boolean(first.aborted)).toBe(false);
				expect(first.error).toContain("provider error after registration");
				expect(registered).toEqual(["IsolatedReleaseFailure"]);
			},
		},
		{
			name: "abort",
			agentId: "IsolatedReleaseAbort",
			firstSignal: () => AbortSignal.abort("caller cancelled"),
			expectFirst: async (first, registered) => {
				// The parent reads the reason a direct launch cancelled before start gives. That launch is also the
				// control that the summary renders an abort reason.
				const direct = await executorModule.runSubprocess({
					cwd: "/unused",
					agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
					task: "Do work",
					index: 0,
					id: "IsolatedReleaseAbortDirect",
					signal: AbortSignal.abort("caller cancelled"),
				});
				const abortReason = (result: SingleResult) =>
					formatTaskResultSummary(result, { totalDurationMs: 0 }).match(/<abort-reason>(.*)<\/abort-reason>/)?.[1];
				expect({
					exitCode: first.exitCode,
					aborted: Boolean(first.aborted),
					registered,
					abortReason: abortReason(first),
					direct: abortReason(direct),
				}).toEqual({
					exitCode: 1,
					aborted: true,
					registered: [],
					abortReason: "Cancelled before start",
					direct: "Cancelled before start",
				});
			},
		},
		{
			name: "a throw before registration",
			agentId: "IsolatedReleaseThrow",
			throwBeforeRegister: true,
			expectFirst: (first, registered) => {
				expect(first.exitCode).toBe(1);
				expect(Boolean(first.aborted)).toBe(false);
				expect(first.error).toContain("session startup failed before registration");
				expect(registered).toEqual([]);
			},
		},
	];

	for (const row of releasePaths) {
		it(`releases its id reservation after ${row.name}`, async () => {
			// If this regresses, an isolated launch that ended (done, failed, cancelled, or thrown before its session
			// registered the id) keeps its id from every later launch, which is then refused as if a live agent owned it.
			const repoRoot = temp.join("main");
			await fs.mkdir(repoRoot, { recursive: true });
			await initRepository(repoRoot);
			const artifactsDir = temp.join("artifacts");
			await fs.mkdir(artifactsDir, { recursive: true });
			const authStorage = createInMemoryAuthStorage();
			cleanups.add(() => authStorage.close());
			const registry = AgentRegistry.global();
			let registered: string[] = [];
			cleanups.add(
				registry.onChange(event => {
					if (event.type === "registered" && event.ref.id === row.agentId) registered.push(event.ref.id);
				}),
			);
			const modelRegistry = mockModels(authStorage, row.makeHandler?.());
			if (row.throwBeforeRegister) {
				const createAgentSession = sdkModule.createAgentSession;
				let sessionCalls = 0;
				vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
					if (sessionCalls++ === 0) throw new Error("session startup failed before registration");
					return createAgentSession(options);
				});
			}
			const launch = (signal?: AbortSignal) =>
				launchIsolated({
					agentId: row.agentId,
					repoRoot,
					artifactsDir,
					mergeMode: "patch",
					authStorage,
					modelRegistry,
					keepAlive: false,
					signal,
					// The stub model answers in a line of text, with no `yield`: that line is the run's result.
					structured: false,
				});

			const first = await launch(row.firstSignal?.());
			await row.expectFirst(first, registered);
			expect(registry.get(row.agentId)).toBeUndefined();

			registered = [];
			const second = await launch();
			expect({
				exitCode: second.exitCode,
				error: second.error,
				output: second.output.trim(),
				registered,
			}).toEqual({ exitCode: 0, error: undefined, output: "The launch's reply.", registered: [row.agentId] });
		}, 90_000);
	}

	it("an isolated launch placed on a worker runs there under the runner's reservation, which the runner releases at its end", async () => {
		// If this regresses, the run a worker hosts for an isolated launch is refused for the id the runner reserved for
		// it, or the runner keeps that reservation once its launch is over.
		const id = "PlacedOnWorker";
		const repoRoot = temp.join("main");
		await fs.mkdir(repoRoot, { recursive: true });
		await initRepository(repoRoot);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const registry = AgentRegistry.global();
		const tokenOf = recordReservations(registry);
		const { pool, authStorage, modelRegistry, launch } = await onWorkerPool(cleanups, temp.join(".omp", "agent"));

		const launched = await launchIsolated({
			agentId: id,
			repoRoot,
			artifactsDir,
			mergeMode: "patch",
			authStorage,
			modelRegistry,
			keepAlive: false,
			structured: false,
			overrides: { ...launch, task: "ping" },
		});

		const reservation = registry.reserveLaunch(id);
		if (reservation !== undefined) registry.releaseLaunch(id, reservation);
		expect({
			onWorker: pool.workers().length,
			exitCode: launched.exitCode,
			error: launched.error,
			output: launched.output.trim(),
			reserved: tokenOf(id) !== undefined,
			held: holdsReservation(registry, id, tokenOf(id)),
			reservable: reservation !== undefined,
		}).toEqual({
			onWorker: 1,
			exitCode: 0,
			error: undefined,
			output: "pong",
			reserved: true,
			held: false,
			reservable: true,
		});
	}, 120_000);

	it("holds an isolated launch's reservation until the runner's end when the worker hosting its run ends mid-run", async () => {
		// If this regresses, the worker hosting the run of an isolated launch takes the runner's reservation as its
		// own, and its end lets the id go while the runner is still to clean up the workspace: a second launch of the
		// id then rebuilds the checkout there, and the runner's cleanup deletes it.
		const id = "WorkerEndsUnderRunner";
		const repoRoot = temp.join("main");
		await fs.mkdir(repoRoot, { recursive: true });
		await initRepository(repoRoot);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, id);
		const registry = AgentRegistry.global();
		const tokenOf = recordReservations(registry);
		const runs: Array<Promise<unknown>> = [];
		// Awaited once the server and the pool below are gone, and the cleanup let go, which ends the run.
		cleanups.add(() => Promise.allSettled(runs));
		const { server, pool, authStorage, modelRegistry, launch } = await onWorkerPool(
			cleanups,
			temp.join(".omp", "agent"),
		);
		// The runner's workspace cleanup, the last step of its end, waits for the test.
		const cleanupReached = Promise.withResolvers<void>();
		const releaseCleanup = Promise.withResolvers<void>();
		cleanups.add(() => releaseCleanup.resolve());
		const native = nativeWorkspace(undefined);
		const openWorkspace: OpenWorkspace = async (root, agentId) => {
			const workspace = await native(root, agentId);
			return {
				...workspace,
				cleanup: async () => {
					cleanupReached.resolve();
					await releaseCleanup.promise;
					await workspace.cleanup();
				},
			};
		};
		const run = launchIsolated({
			agentId: id,
			repoRoot,
			artifactsDir,
			mergeMode: "patch",
			authStorage,
			modelRegistry,
			keepAlive: false,
			structured: false,
			overrides: { ...launch, task: server.holdTask },
			openWorkspace,
		});
		runs.push(run);
		await server.held();
		const [worker] = pool.workers();
		if (!worker) throw new Error("The pool placed the run on the main thread.");
		const heldMidRun = holdsReservation(registry, id, tokenOf(id));
		worker.terminate("worker ended during the isolated launch's run");
		await worker.ended;
		await Promise.race([
			cleanupReached.promise,
			run.then(() => {
				throw new Error("The runner ended without cleaning up its workspace.");
			}),
		]);
		const heldAtRunnerCleanup = holdsReservation(registry, id, tokenOf(id));
		releaseCleanup.resolve();
		const launched = await run;

		expect({
			exitCode: launched.exitCode,
			reserved: tokenOf(id) !== undefined,
			heldMidRun,
			heldAtRunnerCleanup,
			heldAfterRunner: holdsReservation(registry, id, tokenOf(id)),
			workspace: await treeEntries(workspaceDir),
		}).toEqual({
			exitCode: 1,
			reserved: true,
			heldMidRun: true,
			heldAtRunnerCleanup: true,
			heldAfterRunner: false,
			workspace: null,
		});
	}, 120_000);

	it("refuses a second isolated launch while a failed one-shot run's deferred cleanup is still to remove its workspace, and frees the id once it has", async () => {
		// If this regresses, a failed one-shot isolated run whose cleanup outlasts its grace lets its id go while that
		// cleanup is still to remove the workspace: a second launch of the id rebuilds the checkout at the same slot,
		// and the first run's cleanup then deletes it.
		const id = "FailedRunDeferredCleanup";
		const repoRoot = temp.join("main");
		await fs.mkdir(repoRoot, { recursive: true });
		await initRepository(repoRoot);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, id);
		const registry = AgentRegistry.global();
		const tokenOf = recordReservations(registry);
		const released = Promise.withResolvers<void>();
		const releaseLaunch = registry.releaseLaunch.bind(registry);
		vi.spyOn(registry, "releaseLaunch").mockImplementation((releasedId, token) => {
			releaseLaunch(releasedId, token);
			if (releasedId === id && token === tokenOf(id)) released.resolve();
		});
		const authStorage = createInMemoryAuthStorage();
		cleanups.add(() => authStorage.close());
		const modelRegistry = mockModels(authStorage, () => ({ throw: "provider error" }));
		// The first run's session disposal waits for the test, past the run's cleanup grace.
		const disposal = Promise.withResolvers<void>();
		cleanups.add(() => disposal.resolve());
		const createAgentSession = sdkModule.createAgentSession;
		let sessions = 0;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createAgentSession(options);
			if (sessions++ === 0) {
				const dispose = created.session.dispose.bind(created.session);
				vi.spyOn(created.session, "dispose").mockImplementation(async disposeOptions => {
					await disposal.promise;
					await dispose(disposeOptions);
				});
			}
			return created;
		});
		const opened: string[] = [];
		const native = nativeWorkspace(undefined);
		let deferred: Promise<void> | undefined;
		const launch = () =>
			launchIsolated({
				agentId: id,
				repoRoot,
				artifactsDir,
				mergeMode: "patch",
				authStorage,
				modelRegistry,
				keepAlive: false,
				structured: false,
				overrides: {
					cleanupGraceMs: 200,
					onCleanupDeferred: completion => {
						deferred ??= completion;
					},
				},
				openWorkspace: (root, agentId) => {
					opened.push(agentId);
					return native(root, agentId);
				},
			});

		const first = await launch();
		if (!deferred) throw new Error("The first run's cleanup ended within its grace.");
		const whileDeferred = {
			held: holdsReservation(registry, id, tokenOf(id)),
			record: registry.get(id),
			workspace: (await treeEntries(workspaceDir)) !== null,
		};
		const second = await launch();
		disposal.resolve();
		await released.promise;

		const reservation = registry.reserveLaunch(id);
		if (reservation !== undefined) registry.releaseLaunch(id, reservation);
		expect({
			first: { exitCode: first.exitCode, failed: first.error?.includes("provider error") },
			whileDeferred,
			second: {
				exitCode: second.exitCode,
				refused: second.error?.includes(`Agent "${id}" is already owned by another session generation.`),
			},
			opened,
			workspace: await treeEntries(workspaceDir),
			reservable: reservation !== undefined,
		}).toEqual({
			first: { exitCode: 1, failed: true },
			whileDeferred: { held: true, record: undefined, workspace: true },
			second: { exitCode: 1, refused: true },
			// The first run's cleanup removed its own workspace, the only one opened at the slot.
			opened: [id],
			workspace: null,
			reservable: true,
		});
	}, 90_000);
});

// If this regresses, every parked branch-mode agent on a checkout that reads its own baseline (ovnfs) keeps that
// baseline, the parent checkout's uncommitted change, for as long as it stays parked: the copy its checkout read, or
// the copy read back for its branch commit.
it("keeps no baseline of a parked branch-mode agent whose checkout reads its own", async () => {
	const id = "ParkedOwnBaseline";
	const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-"));
	tempRoots.push(artifactsDir);
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue(await isolationHandle());
	vi.spyOn(worktreeModule, "cleanupIsolation").mockResolvedValue();
	/** The baseline each branch commit was given. */
	const committed: WeakRef<object>[] = [];
	const commitSpy = vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async (_dir, baseline) => {
		committed.push(new WeakRef(baseline));
		return { branchName: `omp/task/${id}`, baseSha: "base", rootPatch: WORK_PATCH, nestedPatches: [] };
	});
	const session = agentSession(async () => {});
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		AgentRegistry.global().register({
			id: options.id,
			displayName: options.id,
			kind: "sub",
			session,
			sessionFile: `/tmp/${options.id}.jsonl`,
			status: "running",
		});
		await finalizeFinished(options.id, session, options.onRelease);
		return result(options.id);
	});
	let read: WeakRef<object> | undefined;
	const openWorkspace: OpenWorkspace = async (repoRoot, agentId) =>
		Object.assign(await nativeWorkspace(undefined)(repoRoot, agentId), {
			start: {
				rootPatch: async () => WORK_PATCH,
				baseline: async () => {
					const unstaged = "an uncommitted line of the parent checkout\n".repeat(1_024);
					const baseline = { ...BASELINE, root: { ...BASELINE.root, unstaged } };
					read = new WeakRef(baseline);
					return baseline;
				},
			},
		});

	const settled = await runIsolatedSubprocess({
		baseOptions: {
			cwd: "/repo",
			agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
			task: "Do work",
			index: 0,
			id,
		},
		context: { repoRoot: "/repo" },
		openWorkspace,
		agentId: id,
		mergeMode: "branch",
		artifactsDir,
		buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
	});
	await AgentLifecycleManager.global().park(id);
	// The spy's record of the commit's arguments is not the run's to keep.
	commitSpy.mockClear();
	// A WeakRef keeps its target until the job that made or read it ends; each turn of the event loop ends one. No
	// time passes: the wait is for the loop, not the clock.
	for (let turn = 0; turn < 3; turn++) {
		const { promise: turnEnded, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await turnEnded;
		Bun.gc(true);
	}
	const reading = {
		error: settled.error,
		status: AgentRegistry.global().get(id)?.status,
		adopted: AgentLifecycleManager.global().has(id),
		read: read !== undefined,
		kept: read?.deref() !== undefined,
		committed: committed.length,
		keptCommitted: committed.filter(ref => ref.deref() !== undefined).length,
	};
	// The row: the agent is parked and its release hook kept, and nothing keeps the baseline its checkout read, nor
	// the copy its branch commit was given.
	expect(reading).toEqual({
		error: undefined,
		status: "parked",
		adopted: true,
		read: true,
		kept: false,
		committed: 1,
		keptCommitted: 0,
	});
	await AgentLifecycleManager.global().release(id);
});

// If this regresses, a branch-mode run's end holds two parsed copies of its baseline at once: near the
// isolation-snapshot budget (1 GiB of diff text), twice the memory one copy takes.
it("holds one copy of a branch-mode run's baseline at the run's end", async () => {
	const id = "BaselinePeak";
	/** The baseline's uncommitted diff text. */
	const bytes = 16 * 1024 * 1024;
	const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-"));
	tempRoots.push(artifactsDir);
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue(await isolationHandle());
	vi.spyOn(worktreeModule, "cleanupIsolation").mockResolvedValue();
	let raw: WeakRef<object> | undefined;
	const capture = vi.spyOn(worktreeModule, "captureIsolationBaseline").mockImplementation(async () => {
		const baseline = { ...BASELINE, root: { ...BASELINE.root, unstaged: "u".repeat(bytes) } };
		raw = new WeakRef(baseline);
		return baseline;
	});
	/** The heap before the run, each reading taken while the run's end used the baseline, and the copies it used. */
	let before = 0;
	const readings: { where: string; growth: number; extra: number; rawKept: boolean; sameAsFirst: boolean }[] = [];
	const used: WeakRef<object>[] = [];
	/** The heap after full collections, each from a fresh turn of the event loop, with no frame of the caller on the stack. */
	const settledHeap = async () => {
		for (let turn = 0; turn < 3; turn++) {
			const { promise: turnEnded, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await turnEnded;
			Bun.gc(true);
		}
		return heapStats();
	};
	const measure = async (where: string, baseline: object) => {
		const sameAsFirst = used.length > 0 && used[0]!.deref() === baseline;
		used.push(new WeakRef(baseline));
		// The spies' records of the baselines they saw are not the run's to keep.
		for (const spy of [capture, deltaSpy, commitSpy]) spy.mockClear();
		const stats = await settledHeap();
		readings.push({
			where,
			growth: stats.heapSize - before,
			extra: stats.extraMemorySize,
			rawKept: raw?.deref() !== undefined,
			sameAsFirst,
		});
	};
	const deltaSpy = vi.spyOn(worktreeModule, "captureDeltaPatch").mockImplementation(async (_dir, baseline) => {
		await measure("delta", baseline);
		return { rootPatch: WORK_PATCH, nestedPatches: [] };
	});
	const commitSpy = vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async (_dir, baseline) => {
		await measure("commit", baseline);
		return { branchName: `omp/task/${id}`, baseSha: "base", rootPatch: WORK_PATCH, nestedPatches: [] };
	});
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => result(options.id));
	before = (await settledHeap()).heapSize;

	const settled = await runIsolatedSubprocess({
		baseOptions: {
			cwd: "/repo",
			agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
			task: "Do work",
			index: 0,
			id,
			keepAlive: false,
		},
		context: { repoRoot: "/repo" },
		openWorkspace: nativeWorkspace(undefined),
		agentId: id,
		mergeMode: "branch",
		artifactsDir,
		buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
	});
	const peak = Math.max(...readings.map(reading => reading.growth));
	const report = `heap growth at the run's end over ${before} B before it, the baseline's diff text ${bytes} B: ${JSON.stringify(readings)}`;
	console.log(report);
	// The instrument sees the copy in use (`seen`). The row: the delta and the branch commit get one copy, and no
	// second copy is alive beside it.
	expect(
		{
			error: settled.error,
			readings: readings.map(reading => reading.where),
			commitGotDeltaCopy: readings[1]?.sameAsFirst,
			seen: peak > bytes / 2,
			oneCopy: peak < bytes * 1.5,
		},
		report,
	).toEqual({ error: undefined, readings: ["delta", "commit"], commitGotDeltaCopy: true, seen: true, oneCopy: true });
});
