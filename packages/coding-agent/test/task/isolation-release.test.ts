import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { nativeWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import { executorOptions, taskResult } from "../helpers/Ucodingagen10";

const tempRoots: string[] = [];
/** Order of worktree captures and the run's IRC wake release. */
let events: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	events = [];
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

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
	const result = taskResult(id, "task", { output: "done", durationMs: 1, requests: 0 });
	const baseline = {
		root: { repoRoot: "/repo", headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
		nested: [],
	};
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
		mergedDir: "/repo/isolated",
		backend: natives.IsoBackendKind.Rcopy,
		fellBack: false,
		fallbackReason: null,
	});
	vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(baseline);
	vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(options.cleanup ?? (async () => {}));
	vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: releasePatch, nestedPatches: [] });
	const commitSpy = vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
		events.push("commit");
		return { branchName: `omp/task/${id}`, baseSha: "base", rootPatch: runEndPatch, nestedPatches: [] };
	});
	const session = {
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		dispose: async () => {},
	} as unknown as AgentSession;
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
		await executorModule.finalizeSubagentLifecycle({
			id: options.id,
			session,
			aborted: false,
			keepAlive: true,
			isolated: true,
			agentIdleTtlMs: 0,
			maxIdleAgents: 0,
			reviveSession: async () => session,
			onRelease: options.onRelease,
		});
		return result;
	});

	await runIsolatedSubprocess({
		baseOptions: executorOptions(id, { cwd: "/repo" }),
		context: { repoRoot: "/repo" },
		openWorkspace: nativeWorkspace(undefined),
		agentId: id,
		mergeMode: "branch",
		artifactsDir,
		buildFailureResult: error => ({ ...result, exitCode: 1, error: String(error) }),
	});
	if (options.afterRun) await options.afterRun();
	else await AgentLifecycleManager.global().release(id);
	return commitSpy.mock.calls.length;
}

describe("isolated agent release", () => {
	const patch = "diff --git a/task.txt b/task.txt\n+work\n";

	it.each([
		["ReleaseUnchanged", patch, 1],
		["ReleaseChanged", `${patch}+follow-up\n`, 2],
	] as const)("commits only changed work on release (%s)", async (id, releasePatch, commits) => {
		expect(await commitsAcrossRelease(id, patch, releasePatch)).toBe(commits);
	});

	it("lets held peer messages wake the agent only after the run-end branch is committed", async () => {
		await commitsAcrossRelease("ReleaseAfterCapture", patch, patch);
		expect(events).toEqual(["commit", "irc wakes released"]);
	});

	it("keeps a timed-out shutdown release alive until the sandbox is removed", async () => {
		const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "omp-signal-isolation-"));
		tempRoots.push(sandbox);
		const finishCleanup = Promise.withResolvers<void>();
		const registrations = vi.spyOn(postmortem, "register");
		await commitsAcrossRelease("ReleaseAfterDeadline", patch, patch, {
			cleanup: async () => {
				await finishCleanup.promise;
				await fs.rm(sandbox, { recursive: true });
			},
			afterRun: async () => {
				await AgentLifecycleManager.global().dispose(Date.now());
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

	/**
	 * Runs a patch-mode isolated agent, kept alive unless `oneShot`; `events` records the worktree's captures, commits
	 * and removal, and `worktreeRemoved` is called at the removal. A capture after the removal fails, as one of a
	 * worktree that is gone does. `registered` runs in the executor once the agent is registered, before its lifecycle
	 * step, and `adopted` right after that step, before the run returns. `duringFirstCapture` runs while the first
	 * capture is held; a release the agent's hook starts then is awaited before it goes on. `deferredCleanup` is handed
	 * on as the run's session cleanup that outlived it, `failed` makes the run's result a failure, and
	 * `sessionDispose` is awaited by the agent session's dispose.
	 */
	async function patchRun(
		id: string,
		steps: {
			registered?: () => void;
			adopted?: () => void;
			duringFirstCapture?: () => void;
			deferredCleanup?: Promise<void>;
			failed?: boolean;
			oneShot?: boolean;
			worktreeRemoved?: () => void;
			sessionDispose?: () => Promise<void>;
		},
	) {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-patch-run-"));
		tempRoots.push(artifactsDir);
		const result = taskResult(id, "task", { output: "done", durationMs: 1, requests: 0 });
		vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
			mergedDir: "/repo/isolated",
			backend: natives.IsoBackendKind.Rcopy,
			fellBack: false,
			fallbackReason: null,
		});
		vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue({
			root: { repoRoot: "/repo", headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
			nested: [],
		});
		vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {
			events.push("worktree removed");
			steps.worktreeRemoved?.();
		});
		const firstCapture = Promise.withResolvers<void>();
		const finishFirstCapture = Promise.withResolvers<void>();
		let captures = 0;
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockImplementation(async () => {
			const capture = ++captures;
			events.push(`capture ${capture}`);
			if (events.includes("worktree removed")) throw new Error("ENOENT: the isolated worktree is gone");
			if (capture === 1 && steps.duringFirstCapture) {
				firstCapture.resolve();
				await finishFirstCapture.promise;
			}
			return { rootPatch: patch, nestedPatches: [] };
		});
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
			events.push("commit");
			return { branchName: `omp/task/${id}`, baseSha: "base", rootPatch: patch, nestedPatches: [] };
		});
		const session = {
			prepareForHeadlessAdvisorDrain: () => {},
			waitForAdvisorCatchup: async () => true,
			dispose: async () => {
				await steps.sessionDispose?.();
			},
		} as unknown as AgentSession;
		let released: Promise<void> | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				session,
				sessionFile: `/tmp/${options.id}.jsonl`,
				status: "running",
			});
			steps.registered?.();
			if (steps.deferredCleanup) options.onCleanupDeferred?.(steps.deferredCleanup);
			const onRelease = options.onRelease;
			await executorModule.finalizeSubagentLifecycle({
				id: options.id,
				session,
				aborted: false,
				keepAlive: !steps.oneShot,
				isolated: true,
				agentIdleTtlMs: 0,
				maxIdleAgents: 0,
				reviveSession: async () => session,
				onRelease: onRelease
					? () => {
							released = onRelease();
							return released;
						}
					: undefined,
			});
			steps.adopted?.();
			return steps.failed ? { ...result, exitCode: 1, error: "the run failed" } : result;
		});

		const running = runIsolatedSubprocess({
			baseOptions: executorOptions(id, { cwd: "/repo", keepAlive: !steps.oneShot }),
			context: { repoRoot: "/repo" },
			openWorkspace: nativeWorkspace(undefined),
			agentId: id,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({ ...result, exitCode: 1, error: String(error) }),
		});
		if (steps.duringFirstCapture) {
			await Promise.race([
				firstCapture.promise,
				running.then(settled => {
					throw new Error(`The run ended before its first capture: ${JSON.stringify(settled)}`);
				}),
			]);
			try {
				steps.duringFirstCapture();
				await released;
			} finally {
				finishFirstCapture.resolve();
			}
		}
		return {
			settled: await running,
			patchPath: path.join(artifactsDir, `${id}.patch`),
			releaseStarted: released !== undefined,
		};
	}

	it("removes the worktree only after the run-end capture when the agent's own dispose removes it meanwhile", async () => {
		// An SDK host that disposes the child itself unregisters it while the run still captures the worktree. The
		// removal runs the agent's release hook, which captures and removes the worktree: run under the run-end
		// capture, it removed what that capture read. The release now waits for the run's end, and then has no new
		// work to commit.
		const id = "RemovedDuringCapture";
		const { settled, patchPath, releaseStarted } = await patchRun(id, {
			duringFirstCapture: () => {
				expect(AgentRegistry.global().unregister(id)).toBe(true);
			},
		});

		expect(releaseStarted).toBe(true);
		expect(settled.error).toBeUndefined();
		expect(settled.patchPath).toBe(patchPath);
		expect(await Bun.file(patchPath).text()).toBe(patch);
		expect(events).toEqual(["capture 1", "capture 2", "worktree removed"]);
	});

	it("captures the run's patch before the worktree goes when its agent was removed before the lifecycle step", async () => {
		// The child's session disposed itself during the run, so the executor finds no ref to adopt and calls the
		// release hook itself, still inside the run. That release captured, committed and removed the worktree
		// before the run-end capture read it.
		const id = "RemovedBeforeAdoption";
		const { settled, patchPath } = await patchRun(id, {
			registered: () => {
				expect(AgentRegistry.global().unregister(id)).toBe(true);
			},
		});

		expect(AgentLifecycleManager.global().has(id)).toBe(false);
		expect(settled.error).toBeUndefined();
		expect(settled.patchPath).toBe(patchPath);
		expect(await Bun.file(patchPath).text()).toBe(patch);
		expect(events).toEqual(["capture 1", "capture 2", "worktree removed"]);
	});

	it("leaves a failed run's worktree to a release that took the agent's adoption before the run ended", async () => {
		// A kill or teardown releases the agent just after its adoption. The release drops the adoption at once, but
		// calls the agent's release hook only once it has disposed the session. A run that ended meanwhile saw neither
		// an adoption nor a release asked for, and removed the worktree: the release's capture then failed, and the
		// changes of the failed run, never captured at its end, were lost.
		const id = "ReleasedBeforeRunEnd";
		const lifecycle = AgentLifecycleManager.global();
		const disposing = Promise.withResolvers<void>();
		let releasing: Promise<boolean> | undefined;
		const { settled, patchPath, releaseStarted } = await patchRun(id, {
			failed: true,
			sessionDispose: () => disposing.promise,
			adopted: () => {
				expect(lifecycle.has(id)).toBe(true);
				releasing = lifecycle.release(id);
				expect(lifecycle.has(id)).toBe(false);
			},
		});

		expect(settled.exitCode).toBe(1);
		expect(releaseStarted).toBe(false);
		expect(events).toEqual([]);

		disposing.resolve();
		expect(await releasing).toBe(true);
		expect(events).toEqual(["capture 1", "commit", "worktree removed"]);
		expect(await Bun.file(patchPath).text()).toBe(patch);
	});

	it("removes the worktree itself once a release in flight at the run's end ends without calling the agent's hook", async () => {
		const id = "ReleasedWithoutHook";
		const lifecycle = AgentLifecycleManager.global();
		const released = Promise.withResolvers<void>();
		const removed = Promise.withResolvers<void>();
		const { settled } = await patchRun(id, {
			failed: true,
			adopted: () => {
				// A release of the id is in flight that holds no adoption, so it calls no hook.
				vi.spyOn(lifecycle, "has").mockReturnValue(false);
				vi.spyOn(lifecycle, "isReleasing").mockReturnValue(true);
				vi.spyOn(lifecycle, "whenReleased").mockReturnValue(released.promise);
			},
			worktreeRemoved: () => removed.resolve(),
		});

		expect(settled.exitCode).toBe(1);
		expect(events).toEqual([]);
		released.resolve();
		await removed.promise;
		expect(events).toEqual(["worktree removed"]);
	});

	it.each([
		["a kept-alive agent's queued release", false, ["capture 1", "commit", "worktree removed"]],
		["a one-shot run's worktree cleanup", true, ["worktree removed"]],
	] as const)(
		"runs %s after the run's deferred cleanup fails with its worker gone",
		async (_what, oneShot, expected) => {
			// The run's session dispose outlived the run, and the link to the worker running it closed before it settled:
			// the cleanup main was handed rejects. Nothing writes the worktree any more, so what waited for that cleanup
			// must still capture and remove it.
			const id = oneShot ? "OneShotCleanupLost" : "QueuedCleanupLost";
			const deferred = Promise.withResolvers<void>();
			const removed = Promise.withResolvers<"removed">();
			const failed = Promise.withResolvers<"left behind">();
			const unregisterSink = logger.registerLogSink(event => {
				if (event.message === "Deferred cleanup failed" && event.context?.agentId === id)
					failed.resolve("left behind");
			});
			try {
				const { settled, patchPath } = await patchRun(id, {
					// A kept-alive agent's session disposed itself, so its release only queues behind the run.
					registered: oneShot
						? undefined
						: () => {
								expect(AgentRegistry.global().unregister(id)).toBe(true);
							},
					deferredCleanup: deferred.promise,
					failed: true,
					oneShot,
					worktreeRemoved: () => removed.resolve("removed"),
				});
				expect(settled.exitCode).toBe(1);
				expect(events).not.toContain("worktree removed");

				deferred.reject(new Error("worker link closed"));
				expect(await Promise.race([removed.promise, failed.promise])).toBe("removed");
				expect(events).toEqual([...expected]);
				if (!oneShot) expect(await Bun.file(patchPath).text()).toBe(patch);
			} finally {
				unregisterSink();
			}
		},
	);
});
