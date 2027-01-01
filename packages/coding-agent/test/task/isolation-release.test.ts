import { afterEach, describe, expect, it, vi } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	type BuildCommitMessage,
	mergeIsolatedChanges,
	nativeWorkspace,
	type ReleaseCapture,
	runIsolatedSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import { $ } from "bun";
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
	 * Runs an isolated agent, kept alive unless `oneShot`; `events` records the worktree's captures, commits
	 * and removal, and `worktreeRemoved` is called at the removal. `registered` runs in the executor once the agent is
	 * registered, before its lifecycle step. `duringFirstCapture` runs while the first capture is held; a release the
	 * agent's hook starts then is awaited before it goes on. `deferredCleanup` is handed on as the run's session cleanup
	 * that outlived it, and `failed` makes the run's result a failure. `handedOn` gets each completion the run hands
	 * its caller. `removal` runs at the start of the worktree's removal, which waits for it. `resultObserved` runs as
	 * the run's result comes back, before its capture. `holdWakes` makes the run hold peer messages until its end.
	 * `delta` gives the worktree's delta at each capture (default: `patch`). `baseOptions` are added to the run's
	 * options. `mergeMode` is the run's (default: `patch`). With `branches`, each task branch commit force-updates
	 * `omp/task/<task id>` there with the delta it commits, as the real commit does. `releaseCaptured` gets each
	 * release capture the run reports.
	 */
	async function patchRun(
		id: string,
		steps: {
			registered?: () => void;
			duringFirstCapture?: () => void;
			deferredCleanup?: Promise<void>;
			failed?: boolean;
			oneShot?: boolean;
			handedOn?: (completion: Promise<void>) => unknown;
			worktreeRemoved?: () => void;
			removal?: () => Promise<void>;
			resultObserved?: () => unknown;
			holdWakes?: boolean;
			delta?: () => string;
			baseOptions?: Partial<executorModule.ExecutorOptions>;
			mergeMode?: "patch" | "branch";
			branches?: Map<string, string>;
			releaseCaptured?: (capture: ReleaseCapture) => void;
			buildCommitMessage?: BuildCommitMessage;
			/** Receives the commit-message callback each branch commit is given. */
			commitMessages?: unknown[];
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
			if (steps.removal) await steps.removal();
			events.push("worktree removed");
			steps.worktreeRemoved?.();
		});
		const firstCapture = Promise.withResolvers<void>();
		const finishFirstCapture = Promise.withResolvers<void>();
		let captures = 0;
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockImplementation(async () => {
			const capture = ++captures;
			events.push(`capture ${capture}`);
			if (capture === 1 && steps.duringFirstCapture) {
				firstCapture.resolve();
				await finishFirstCapture.promise;
			}
			return { rootPatch: steps.delta?.() ?? patch, nestedPatches: [] };
		});
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(
			async (_dir, _baseline, taskId, _description, commitMessage, delta) => {
				events.push("commit");
				steps.commitMessages?.push(commitMessage);
				if (!steps.branches) {
					return { branchName: `omp/task/${id}`, baseSha: "base", rootPatch: patch, nestedPatches: [] };
				}
				const branchName = `omp/task/${taskId}`;
				const rootPatch = delta?.rootPatch ?? "";
				steps.branches.set(branchName, rootPatch);
				return { branchName, baseSha: "base", rootPatch, nestedPatches: [] };
			},
		);
		const session = {
			prepareForHeadlessAdvisorDrain: () => {},
			waitForAdvisorCatchup: async () => true,
			dispose: async () => {},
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
			if (steps.holdWakes) options.deferIrcWakeRelease?.(() => events.push("irc wakes released"));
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
			return steps.failed ? { ...result, exitCode: 1, error: "the run failed" } : result;
		});

		const running = runIsolatedSubprocess({
			baseOptions: executorOptions(id, {
				cwd: "/repo",
				keepAlive: !steps.oneShot,
				onCleanupDeferred: steps.handedOn,
				...steps.baseOptions,
			}),
			context: { repoRoot: "/repo" },
			openWorkspace: nativeWorkspace(undefined),
			agentId: id,
			mergeMode: steps.mergeMode ?? "patch",
			artifactsDir,
			buildFailureResult: error => ({ ...result, exitCode: 1, error: String(error) }),
			onSubprocessResult: steps.resultObserved ? () => steps.resultObserved?.() : undefined,
			onReleaseCapture: steps.releaseCaptured,
			buildCommitMessage: steps.buildCommitMessage,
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
			releasePatchPath: path.join(artifactsDir, `${id}.release.patch`),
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

	it("hands its caller a cleanup that waits for a kept-alive agent's queued release, which writes the agent's artifacts", async () => {
		// If this regresses, the last cleanup the run hands its caller is the run's session cleanup alone: once that is
		// done, the caller removes the artifacts directory the queued release still captures into.
		const id = "QueuedReleaseHandedOn";
		const deferred = Promise.withResolvers<void>();
		const handedOn: Promise<void>[] = [];
		// A failed run has no run-end capture to wait for the cleanup it deferred: the run returns at once.
		const { settled } = await patchRun(id, {
			// The agent's session disposed itself, so its release only queues behind the run.
			registered: () => {
				expect(AgentRegistry.global().unregister(id)).toBe(true);
			},
			deferredCleanup: deferred.promise,
			failed: true,
			handedOn: completion => handedOn.push(completion),
		});
		deferred.resolve();
		const last = handedOn.at(-1);
		if (!last) throw new Error("Expected the run to hand its caller a cleanup");
		// What the queued release did by the time the caller's last cleanup settles.
		const done = await last.then(() => [...events]);

		expect({ exitCode: settled.exitCode, done }).toEqual({
			exitCode: 1,
			done: ["capture 1", "commit", "worktree removed"],
		});
	});

	/** A thrown value `String()` cannot convert: a step that formats it with `String()` throws again. */
	function unprintable(): unknown {
		return Object.create(null);
	}

	const OUTLASTED_GRACE = "Isolated subagent's deferred cleanup outlasted the cleanup grace; capturing without it";

	/** The `error` of each warning logged under `message`, in order. */
	function loggedErrors(warn: { mock: { calls: unknown[][] } }, message: string): unknown[] {
		return warn.mock.calls
			.filter(([logged]) => logged === message)
			.map(([, context]) => (context as { error?: unknown } | undefined)?.error);
	}

	it.each([{ ending: "outlasts the cleanup grace" }, { ending: "fails" }])(
		"captures a finished run's patch when the cleanup the run deferred $ending",
		async ({ ending }) => {
			const warn = vi.spyOn(logger, "warn");
			const id = ending === "fails" ? "DeferredCleanupFailed" : "DeferredCleanupSlow";
			const deferred = Promise.withResolvers<void>();
			const { settled, patchPath } = await patchRun(id, {
				deferredCleanup: deferred.promise,
				// The capture waits for the deferred cleanup only for the grace; a cleanup that fails ends that wait.
				...(ending === "fails"
					? { resultObserved: () => deferred.reject(new Error("worker link closed")) }
					: { baseOptions: { cleanupGraceMs: 0 } }),
			});
			const atReturn = [...events];
			deferred.resolve();

			expect({
				exitCode: settled.exitCode,
				error: settled.error,
				patch: await Bun.file(patchPath).text(),
				atReturn,
				outlasted: loggedErrors(warn, OUTLASTED_GRACE).length,
				failed: loggedErrors(warn, "Isolated subagent's deferred cleanup failed"),
			}).toEqual({
				exitCode: 0,
				error: undefined,
				patch,
				// The kept-alive agent's release removes the worktree later.
				atReturn: ["capture 1"],
				outlasted: ending === "fails" ? 0 : 1,
				failed: ending === "fails" ? ["Error: worker link closed"] : [],
			});
		},
	);

	it("captures a one-shot run's writes made after its run-end capture before the worktree goes", async () => {
		const id = "OneShotLateWrite";
		const deferred = Promise.withResolvers<void>();
		const handedOn: Array<Promise<void>> = [];
		let worktree = patch;
		const { settled, patchPath, releasePatchPath } = await patchRun(id, {
			oneShot: true,
			deferredCleanup: deferred.promise,
			delta: () => worktree,
			baseOptions: { cleanupGraceMs: 0 },
			handedOn: completion => handedOn.push(completion),
		});
		const atReturn = [...events];
		// An owner job the run left going writes the worktree after the run-end capture read it, then ends.
		worktree = `${patch}+written after the capture\n`;
		deferred.resolve();
		await handedOn.at(-1);
		const release = Bun.file(releasePatchPath);

		expect({
			exitCode: settled.exitCode,
			patch: await Bun.file(patchPath).text(),
			atReturn,
			late: (await release.exists()) ? await release.text() : "not captured",
			done: [...events],
		}).toEqual({
			exitCode: 0,
			patch,
			atReturn: ["capture 1"],
			late: `${patch}+written after the capture\n`,
			done: ["capture 1", "capture 2", "commit", "worktree removed"],
		});
	});

	it.each<{ failing: "history record" | "commit" | "nothing" }>([
		{ failing: "history record" },
		{ failing: "commit" },
		{ failing: "nothing" },
	])("names a one-shot run's late writes in its log when the release's $failing fails", async ({ failing }) => {
		// If this regresses, a failed history record (on a worker, a call to main) or a failed commit ends the
		// release after it saved the patch, and no log names the patch file or the branch.
		const warn = vi.spyOn(logger, "warn");
		const id = `LateWrite${failing === "history record" ? "History" : failing === "commit" ? "Commit" : "Kept"}`;
		const deferred = Promise.withResolvers<void>();
		const handedOn: Array<Promise<void>> = [];
		let worktree = patch;
		const { releasePatchPath } = await patchRun(id, {
			oneShot: true,
			deferredCleanup: deferred.promise,
			delta: () => worktree,
			baseOptions: { cleanupGraceMs: 0 },
			handedOn: completion => handedOn.push(completion),
		});
		if (failing === "history record") {
			vi.spyOn(AgentRegistry.global(), "setHistory").mockImplementation(() => {
				throw new Error("main link closed");
			});
		}
		if (failing === "commit") {
			vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
				events.push("commit");
				throw new Error("git commit failed");
			});
		}
		worktree = `${patch}+written after the capture\n`;
		deferred.resolve();
		await handedOn.at(-1);
		const release = Bun.file(releasePatchPath);

		expect({
			late: (await release.exists()) ? await release.text() : "not on disk",
			logged: warn.mock.calls
				.filter(([message]) => message === "Isolated subagent's work written after its result is kept")
				.map(([, context]) => {
					const field = (key: string): unknown => {
						return context && typeof context === "object" && key in context
							? Reflect.get(context, key)
							: undefined;
					};
					return {
						patchPath: field("patchPath"),
						branchName: field("branchName"),
						branchMayBePartial: field("branchMayBePartial"),
					};
				}),
			historyFailed: loggedErrors(warn, "Isolated subagent's release history record failed"),
			done: [...events],
		}).toEqual({
			late: `${patch}+written after the capture\n`,
			logged: [
				{ patchPath: releasePatchPath, branchName: `omp/task/${id}`, branchMayBePartial: failing === "commit" },
			],
			historyFailed: failing === "history record" ? ["Error: main link closed", "Error: main link closed"] : [],
			done: ["capture 1", "capture 2", "commit", "worktree removed"],
		});
	});

	it.each([{ late: true }, { late: false }])(
		"keeps a one-shot branch-mode run's late writes when its caller merges and deletes the task branch (late $late)",
		async ({ late }) => {
			// If this regresses, the late writes are committed onto `omp/task/<id>` after the caller read the branch's
			// commits, and the caller's delete of the merged branch takes them: they are in no branch.
			const warn = vi.spyOn(logger, "warn");
			const id = late ? "BranchLateWrite" : "BranchNoLateWrite";
			const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-merge-"));
			tempRoots.push(repoRoot);
			await $`git init -q ${repoRoot}`.quiet();
			const deferred = Promise.withResolvers<void>();
			const handedOn: Array<Promise<void>> = [];
			const branches = new Map<string, string>();
			const captures: ReleaseCapture[] = [];
			let worktree = patch;
			const { settled } = await patchRun(id, {
				oneShot: true,
				mergeMode: "branch",
				branches,
				deferredCleanup: deferred.promise,
				delta: () => worktree,
				baseOptions: { cleanupGraceMs: 0 },
				handedOn: completion => handedOn.push(completion),
				releaseCaptured: capture => captures.push(capture),
			});
			const merged: string[] = [];
			vi.spyOn(worktreeModule, "mergeTaskBranches").mockImplementation(async (_repoRoot, toMerge) => {
				// The caller reads each branch's commits and applies them...
				for (const { branchName } of toMerge) merged.push(branches.get(branchName) ?? "no branch");
				// ...while an owner job the run left going writes the worktree, then ends.
				if (late) worktree = `${patch}+written after the capture\n`;
				deferred.resolve();
				await handedOn.at(-1);
				return { merged: toMerge.map(({ branchName }) => branchName), failed: [] };
			});
			vi.spyOn(worktreeModule, "cleanupTaskBranches").mockImplementation(async (_repoRoot, names) => {
				for (const name of names) branches.delete(name);
			});

			const outcome = await mergeIsolatedChanges({ result: settled, repoRoot, mergeMode: "branch" });

			expect({
				branchName: settled.branchName,
				applied: outcome.changesApplied,
				merged,
				left: Object.fromEntries(branches),
				captures: captures.map(({ patchPath }) => path.basename(patchPath)),
				logged: warn.mock.calls
					.filter(([message]) => message === "Isolated subagent's work written after its result is kept")
					.map(([, context]) =>
						context && typeof context === "object" && "branchName" in context ? context.branchName : undefined,
					),
			}).toEqual({
				branchName: `omp/task/${id}`,
				applied: true,
				merged: [patch],
				left: late ? { [`omp/task/${id}.release`]: `${patch}+written after the capture\n` } : {},
				captures: late ? [`${id}.patch`] : [],
				logged: late ? [`omp/task/${id}.release`] : [],
			});
		},
	);

	it.each([{ hook: "throws" }, { hook: "rejects" }])(
		"keeps a finished run's result when the caller's hook $hook on the cleanup the run deferred",
		async ({ hook }) => {
			const warn = vi.spyOn(logger, "warn");
			const id = hook === "throws" ? "DeferredHandoffThrows" : "DeferredHandoffRejects";
			const deferred = Promise.withResolvers<void>();
			const { settled, patchPath } = await patchRun(id, {
				deferredCleanup: deferred.promise,
				// The hook fails on the first completion it is handed: the cleanup the run's session deferred.
				handedOn: completion => {
					if (completion !== deferred.promise) return undefined;
					if (hook === "throws") throw unprintable();
					return Promise.reject(unprintable());
				},
				resultObserved: () => deferred.resolve(),
			});
			await scheduler.yield();

			expect({
				exitCode: settled.exitCode,
				error: settled.error,
				patch: await Bun.file(patchPath).text(),
				handoffFailures: loggedErrors(warn, "Isolated subagent's cleanup handoff failed"),
			}).toEqual({
				exitCode: 0,
				error: undefined,
				patch,
				handoffFailures: ["[unprintable thrown value]"],
			});
		},
	);

	it.each([{ hook: "takes" }, { hook: "throws" }])(
		"hands on a one-shot run's worktree removal still running at the cleanup deadline (the caller's hook $hook)",
		async ({ hook }) => {
			const warn = vi.spyOn(logger, "warn");
			const id = hook === "throws" ? "OneShotRemovalHandoffThrows" : "OneShotRemovalSlow";
			const removal = Promise.withResolvers<void>();
			const handedOn: Array<Promise<void>> = [];
			const { settled, patchPath } = await patchRun(id, {
				oneShot: true,
				removal: () => removal.promise,
				baseOptions: { cleanupGraceMs: 0 },
				handedOn: completion => {
					handedOn.push(completion);
					if (hook === "throws") throw unprintable();
				},
			});
			const atReturn = [...events];
			removal.resolve();
			await Promise.all(handedOn);

			expect({
				exitCode: settled.exitCode,
				patch: await Bun.file(patchPath).text(),
				atReturn,
				handed: handedOn.length,
				done: [...events],
				handoffFailures: loggedErrors(warn, "Isolated subagent's cleanup handoff failed"),
				runEndFailures: loggedErrors(warn, "Isolated subagent's run-end cleanup failed"),
			}).toEqual({
				exitCode: 0,
				patch,
				atReturn: ["capture 1"],
				handed: 1,
				done: ["capture 1", "worktree removed"],
				// A hook that throws has still been handed the cleanup, which goes on, tracked by the run.
				handoffFailures: hook === "throws" ? ["[unprintable thrown value]"] : [],
				runEndFailures: [],
			});
		},
	);

	it("keeps a one-shot run's result when its worktree removal fails", async () => {
		const warn = vi.spyOn(logger, "warn");
		const id = "OneShotRemovalFails";
		const { settled, patchPath } = await patchRun(id, {
			oneShot: true,
			removal: async () => {
				throw new Error("worktree busy");
			},
		});

		expect({
			exitCode: settled.exitCode,
			error: settled.error,
			patch: await Bun.file(patchPath).text(),
			runEndFailures: loggedErrors(warn, "Isolated subagent's run-end cleanup failed"),
		}).toEqual({
			exitCode: 0,
			error: undefined,
			patch,
			runEndFailures: ["Error: worktree busy"],
		});
	});

	it.each([{ fault: "throws" }, { fault: "rejects" }])(
		"keeps a finished run's result and patch when its result observer $fault",
		async ({ fault }) => {
			const warn = vi.spyOn(logger, "warn");
			const id = fault === "throws" ? "ResultObserverThrows" : "ResultObserverRejects";
			const { settled, patchPath } = await patchRun(id, {
				resultObserved: () => {
					if (fault === "throws") throw unprintable();
					return Promise.reject(unprintable());
				},
			});
			await scheduler.yield();

			expect({
				exitCode: settled.exitCode,
				error: settled.error,
				patch: await Bun.file(patchPath).text(),
				observerFailures: loggedErrors(warn, "Isolated subagent's result observer failed"),
			}).toEqual({
				exitCode: 0,
				error: undefined,
				patch,
				observerFailures: ["[unprintable thrown value]"],
			});
		},
	);

	it.each([{ fault: "throws" }, { fault: "rejects" }])(
		"keeps a finished run's result when its wake release $fault and its reservation release throws",
		async ({ fault }) => {
			const warn = vi.spyOn(logger, "warn");
			const id = fault === "throws" ? "WakeReleaseThrows" : "WakeReleaseRejects";
			const registry = AgentRegistry.global();
			const releaseLaunch = registry.releaseLaunch.bind(registry);
			vi.spyOn(registry, "releaseLaunch").mockImplementation((agentId, token) => {
				releaseLaunch(agentId, token);
				// A worker's call to main that times out.
				if (agentId === id) throw unprintable();
			});
			const { settled, patchPath } = await patchRun(id, {
				holdWakes: true,
				baseOptions: {
					deferIrcWakeRelease: () => {
						if (fault === "throws") throw unprintable();
						return Promise.reject(unprintable());
					},
				},
			});
			await scheduler.yield();

			expect({
				exitCode: settled.exitCode,
				error: settled.error,
				patch: await Bun.file(patchPath).text(),
				wakeFailures: loggedErrors(warn, "Isolated subagent's wake release failed"),
				reservationFailures: loggedErrors(warn, "Isolated subagent's launch reservation release failed"),
			}).toEqual({
				exitCode: 0,
				error: undefined,
				patch,
				wakeFailures: ["[unprintable thrown value]"],
				reservationFailures: ["[unprintable thrown value]"],
			});
		},
	);

	it("keeps a finished run's result and patch when the record of its artifacts throws", async () => {
		// If this regresses, the failed record (on a worker, a call to main) sends the capture that succeeded into the
		// capture-failure path, and the run reports a patch capture failure with no patch.
		const warn = vi.spyOn(logger, "warn");
		const id = "ArtifactRecordThrows";
		const registry = AgentRegistry.global();
		const setHistory = registry.setHistory.bind(registry);
		const failedRecords: unknown[] = [];
		vi.spyOn(registry, "setHistory").mockImplementation((agentId, history, expectedSessionFile) => {
			if (agentId === id && history.patchPath?.endsWith(`${id}.patch`)) {
				failedRecords.push(path.basename(history.patchPath));
				throw new Error("main link closed");
			}
			return setHistory(agentId, history, expectedSessionFile);
		});
		const { settled, patchPath } = await patchRun(id, {});

		expect({
			exitCode: settled.exitCode,
			error: settled.error,
			patchPath: settled.patchPath,
			isolated: settled.isolated,
			patch: await Bun.file(patchPath).text(),
			failedRecords,
			recordFailures: loggedErrors(warn, "Isolated subagent's artifact record failed"),
		}).toEqual({
			exitCode: 0,
			error: undefined,
			patchPath,
			isolated: true,
			patch,
			failedRecords: [`${id}.patch`],
			recordFailures: ["Error: main link closed"],
		});
	});

	it("commits the run's branch with the fallback message when its commit message factory throws", async () => {
		// If this regresses, the factory's throw (its settings read is a call to main on a worker) sends the run into
		// the branch-commit failure path: the run reports a failed commit and hands its caller no branch.
		const warn = vi.spyOn(logger, "warn");
		const id = "CommitMessageFactoryThrows";
		const commitMessages: unknown[] = [];
		const { settled } = await patchRun(id, {
			oneShot: true,
			mergeMode: "branch",
			commitMessages,
			buildCommitMessage: () => {
				throw new Error("settings read timed out");
			},
		});

		expect({
			exitCode: settled.exitCode,
			error: settled.error,
			branchName: settled.branchName,
			commitMessages,
			setupFailures: loggedErrors(warn, "Isolation commit message setup failed; the fallback message is used"),
		}).toEqual({
			exitCode: 0,
			error: undefined,
			branchName: `omp/task/${id}`,
			commitMessages: [undefined],
			setupFailures: ["Error: settings read timed out"],
		});
	});
});

describe("isolated agent whose release is in flight as its run ends", () => {
	const WORK_PATCH = "diff --git a/task.txt b/task.txt\n+work\n";
	const BASELINE = {
		root: { repoRoot: "/repo", headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
		nested: [],
	};

	function agentSession(dispose: () => Promise<void>): AgentSession {
		return {
			prepareForHeadlessAdvisorDrain: () => {},
			waitForAdvisorCatchup: async () => true,
			dispose,
		} as unknown as AgentSession;
	}

	/** The run's lifecycle step for a kept-alive agent that finished, or was cut off with `aborted`. */
	function finalizeRun(id: string, session: AgentSession, onRelease: () => Promise<void>, aborted: boolean) {
		return executorModule.finalizeSubagentLifecycle({
			id,
			session,
			aborted,
			keepAlive: true,
			isolated: true,
			agentIdleTtlMs: 0,
			maxIdleAgents: 0,
			reviveSession: async () => session,
			onRelease,
		});
	}

	/**
	 * A run's release hook as main calls it for a run on a worker: the call reaches the run's thread only after what
	 * that thread is doing, here once {@link deliver} is called.
	 */
	interface HookOverLink {
		/** The hook main calls in place of the run's `onRelease`. */
		over: (onRelease: () => Promise<void>) => () => Promise<void>;
		/** The hook's call on the run's thread, once main has called the hook. */
		ran?: Promise<void>;
		/** Settles once the call has reached the run's hook, whose capture, if it makes one, has then been taken. */
		started: Promise<void>;
		deliver: () => void;
	}

	function hookOverLink(): HookOverLink {
		const delivered = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const link: HookOverLink = {
			started: started.promise,
			deliver: () => delivered.resolve(),
			over: onRelease => () => {
				link.ran = delivered.promise.then(() => {
					const release = onRelease();
					started.resolve();
					return release;
				});
				return link.ran;
			},
		};
		return link;
	}

	/**
	 * Starts a kept-alive patch-mode isolated run of `id` in a real worktree directory whose `task.txt` holds the
	 * agent's work, and does not wait for it. A capture reads that file at once: in a worktree whose removal has begun
	 * it finds the work gone, an empty delta as git reports once an added file is deleted, and in a removed worktree it
	 * fails. The removal deletes `task.txt`, settles `removing`, and removes the directory only once `finishRemoval` is
	 * called. Each capture, commit and removal goes to {@link events}, and `committed` holds the root patch of each
	 * commit. `finish` runs in the run once the agent is registered with `session`, given the run's release hook; the
	 * run then succeeds, or with `aborted` ends cut off, leaving `lateCleanup` (its owner jobs, say) going on when
	 * given. `handedOn` holds each completion the run hands its caller. With `commitFailsAtEnd` the run is in branch
	 * mode and its end's commit to the task branch fails (`commit failed`), so the run hands its caller a recovery patch.
	 */
	async function startInWorktree(
		id: string,
		session: AgentSession,
		finish: (onRelease: () => Promise<void>) => Promise<void>,
		{
			aborted = false,
			lateCleanup,
			commitFailsAtEnd = false,
		}: { aborted?: boolean; lateCleanup?: Promise<void>; commitFailsAtEnd?: boolean } = {},
	) {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-in-flight-"));
		tempRoots.push(root);
		const worktree = path.join(root, "worktree");
		const taskFile = path.join(worktree, "task.txt");
		const artifactsDir = path.join(root, "artifacts");
		await Bun.write(taskFile, "work\n");
		await fs.mkdir(artifactsDir);
		vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
			mergedDir: worktree,
			backend: natives.IsoBackendKind.Rcopy,
			fellBack: false,
			fallbackReason: null,
		});
		vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(BASELINE);
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockImplementation(async () => {
			if (!existsSync(worktree)) {
				events.push("capture of a removed worktree");
				throw new Error(`fatal: cannot change to '${worktree}': No such file or directory`);
			}
			if (!existsSync(taskFile)) {
				events.push("capture of a worktree being removed");
				return { rootPatch: "", nestedPatches: [] };
			}
			events.push("capture");
			return {
				rootPatch: `diff --git a/task.txt b/task.txt\n+${readFileSync(taskFile, "utf8")}`,
				nestedPatches: [],
			};
		});
		const removing = Promise.withResolvers<void>();
		const removal = Promise.withResolvers<void>();
		vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {
			events.push("cleanup");
			await fs.rm(taskFile, { force: true });
			removing.resolve();
			await removal.promise;
			await fs.rm(worktree, { recursive: true, force: true });
		});
		const committed: string[] = [];
		let commitFails = commitFailsAtEnd;
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(
			async (_dir, _baseline, _taskId, _description, _commitMessage, delta) => {
				if (commitFails) {
					commitFails = false;
					events.push("commit failed");
					throw new Error("the task branch could not be committed");
				}
				events.push("commit");
				committed.push(delta?.rootPatch ?? "");
				return {
					branchName: `omp/task/${id}`,
					baseSha: "base",
					rootPatch: delta?.rootPatch ?? "",
					nestedPatches: [],
				};
			},
		);
		const done = taskResult(id, "task", { output: "done", durationMs: 1, requests: 0 });
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session,
				sessionFile: path.join(root, `${id}.jsonl`),
				status: "running",
			});
			if (!options.onRelease) throw new Error("Expected a release hook for a kept-alive isolated run");
			await finish(options.onRelease);
			if (lateCleanup) options.onCleanupDeferred?.(lateCleanup);
			return aborted ? { ...done, exitCode: 1, aborted: true, error: "cancelled" } : done;
		});
		const handedOn: Promise<void>[] = [];
		const settled = runIsolatedSubprocess({
			baseOptions: executorOptions(id, { cwd: "/repo", onCleanupDeferred: completion => handedOn.push(completion) }),
			context: { repoRoot: "/repo" },
			openWorkspace: nativeWorkspace(undefined),
			agentId: id,
			mergeMode: commitFailsAtEnd ? "branch" : "patch",
			artifactsDir,
			buildFailureResult: error => ({ ...done, exitCode: 1, error: String(error) }),
		});
		return {
			settled,
			/** Which comes first: the run returns, or its end starts removing the worktree. */
			firstEnd: Promise.race([settled.then(() => "returned"), removing.promise.then(() => "removal started")]),
			finishRemoval: removal.resolve,
			/** The `<id>.patch` the run's end writes for its caller, which applies it after the run. */
			patchPath: path.join(artifactsDir, `${id}.patch`),
			patch: async () => {
				const file = Bun.file(path.join(artifactsDir, `${id}.patch`));
				return (await file.exists()) ? file.text() : null;
			},
			/** The snapshot a release writes beside the patches the run's end handed its caller, if any. */
			releasePatch: async () => {
				const file = Bun.file(path.join(artifactsDir, `${id}.release.patch`));
				return (await file.exists()) ? file.text() : null;
			},
			worktree,
			taskFile,
			committed,
			handedOn,
		};
	}

	it.each([
		["a cut-off run's work", true, [WORK_PATCH]],
		["a finished run's patch", false, []],
	] as const)(
		"keeps %s when a release in flight refused its adoption and the hook reaches the run after its end",
		async (_what, aborted, commits) => {
			// If this regresses, on a worker the run's end finds nothing queued and no adoption, since the hook of the
			// release that refused the adoption reaches the run's thread only after that end, and removes the worktree.
			// The late hook then captures the worktree being removed: a cut-off run's work is in no patch and on no
			// task branch, and a finished run's own patch, which its caller applies later, is written over with an
			// empty one.
			const id = aborted ? "CutOffReleasedInFlight" : "FinishedReleasedInFlight";
			const disposing = Promise.withResolvers<void>();
			const session = agentSession(() => disposing.promise);
			let releasing: Promise<boolean> | undefined;
			const link = hookOverLink();
			const run = await startInWorktree(
				id,
				session,
				async onRelease => {
					// The parent releases the agent and holds the release while it disposes the agent's session; the
					// run's lifecycle step then finds the release in flight, which refuses the adoption and calls the
					// run's hook.
					releasing = AgentLifecycleManager.global().release(id);
					await finalizeRun(id, session, link.over(onRelease), aborted);
				},
				{ aborted },
			);
			const firstEnd = await run.firstEnd;
			if (!link.ran) throw new Error("Expected the refused adoption to call the run's release hook");
			link.deliver();
			await link.started;
			run.finishRemoval();
			const settled = await run.settled;
			disposing.resolve();
			expect(await releasing).toBe(true);
			await Promise.allSettled([link.ran, ...run.handedOn]);

			expect({
				patch: await run.patch(),
				committed: run.committed,
				events,
				firstEnd,
				aborted: settled.aborted ?? false,
				worktreeLeft: existsSync(run.worktree),
				handedOn: run.handedOn.length,
			}).toEqual({
				patch: WORK_PATCH,
				committed: [...commits],
				events: aborted ? ["capture", "commit", "cleanup"] : ["capture", "capture", "cleanup"],
				firstEnd: "returned",
				aborted,
				worktreeLeft: false,
				handedOn: 1,
			});
		},
	);

	it("captures a cut-off run's work only once the cleanup the run deferred is done, when the hook of a release in flight reaches the run after its end", async () => {
		// If this regresses, the release the late hook starts captures and removes the worktree while what the run left
		// going on (its owner jobs, its session's shutdown) still writes it: what they write is in no patch and on no
		// task branch.
		const id = "CutOffReleasedInFlightWithLateCleanup";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		const lateCleanup = Promise.withResolvers<void>();
		let releasing: Promise<boolean> | undefined;
		const link = hookOverLink();
		const run = await startInWorktree(
			id,
			session,
			async onRelease => {
				releasing = AgentLifecycleManager.global().release(id);
				await finalizeRun(id, session, link.over(onRelease), true);
			},
			{ aborted: true, lateCleanup: lateCleanup.promise },
		);
		const settled = await run.settled;
		link.deliver();
		await link.started;
		// An owner job writes the worktree before the cleanup the run deferred is done.
		await Bun.write(run.taskFile, "work\nlate\n");
		lateCleanup.resolve();
		run.finishRemoval();
		disposing.resolve();
		expect(await releasing).toBe(true);
		await Promise.allSettled([link.ran, ...run.handedOn]);

		expect({
			patch: await run.patch(),
			committed: run.committed,
			events,
			aborted: settled.aborted ?? false,
			worktreeLeft: existsSync(run.worktree),
		}).toEqual({
			patch: `${WORK_PATCH}late\n`,
			committed: [`${WORK_PATCH}late\n`],
			events: ["capture", "commit", "cleanup"],
			aborted: true,
			worktreeLeft: false,
		});
	});

	it("leaves the patch its caller applies alone when the hook of a release in flight reaches the run after its end and the run's work is unchanged", async () => {
		// If this regresses, the release the late hook starts writes the unchanged delta again: over `<id>.patch` while
		// the caller, which has the run's result, applies that file, or beside it as a release snapshot that duplicates
		// the run's work.
		const id = "FinishedReleasedInFlightPatchApplied";
		const applying = "the caller applies this patch\n";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		let releasing: Promise<boolean> | undefined;
		const link = hookOverLink();
		const run = await startInWorktree(id, session, async onRelease => {
			releasing = AgentLifecycleManager.global().release(id);
			await finalizeRun(id, session, link.over(onRelease), false);
		});
		const firstEnd = await run.firstEnd;
		// The caller has the run's result, and applies its patch.
		await Bun.write(run.patchPath, applying);
		link.deliver();
		await link.started;
		run.finishRemoval();
		disposing.resolve();
		expect(await releasing).toBe(true);
		await Promise.allSettled([link.ran, ...run.handedOn]);

		expect({
			patch: await run.patch(),
			releasePatch: await run.releasePatch(),
			committed: run.committed,
			events,
			firstEnd,
			worktreeLeft: existsSync(run.worktree),
		}).toEqual({
			patch: applying,
			releasePatch: null,
			committed: [],
			events: ["capture", "capture", "cleanup"],
			firstEnd: "returned",
			worktreeLeft: false,
		});
	});

	it("keeps the patch a finished run hands its caller when the agent changes its work in a later turn and is then released", async () => {
		// If this regresses, the release writes the agent's later work over the `<id>.patch` the run's result points
		// to, which a caller that applies changes by hand has not applied yet: it then applies the later work, or an
		// empty patch where the later turn undid the run's.
		const id = "FinishedThenChangedThenReleased";
		const session = agentSession(async () => {});
		let released: Promise<void> | undefined;
		const run = await startInWorktree(id, session, onRelease =>
			finalizeRun(
				id,
				session,
				() => {
					released = onRelease();
					return released;
				},
				false,
			),
		);
		const settled = await run.settled;
		// The kept-alive agent's later turn (a peer message woke it) changes the worktree; then it is released.
		await Bun.write(run.taskFile, "work\nlater\n");
		run.finishRemoval();
		expect(await AgentLifecycleManager.global().release(id)).toBe(true);
		await released;

		expect({
			resultPatchPath: settled.patchPath,
			patch: await run.patch(),
			releasePatch: await run.releasePatch(),
			committed: run.committed,
			events,
			worktreeLeft: existsSync(run.worktree),
		}).toEqual({
			resultPatchPath: run.patchPath,
			patch: WORK_PATCH,
			releasePatch: `${WORK_PATCH}later\n`,
			committed: [`${WORK_PATCH}later\n`],
			events: ["capture", "capture", "commit", "cleanup"],
			worktreeLeft: false,
		});
	});

	it.each([
		["unchanged", undefined, null, [], ["capture", "commit failed", "capture", "capture", "cleanup"]],
		[
			"changed in a later turn",
			"work\nlater\n",
			`${WORK_PATCH}later\n`,
			[`${WORK_PATCH}later\n`],
			["capture", "commit failed", "capture", "capture", "commit", "cleanup"],
		],
	] as const)(
		"keeps the recovery patch a branch-mode run hands its caller when its commit failed and the agent, its work %s, is released",
		async (how, laterWork, releasePatch, commits, expectedEvents) => {
			// If this regresses, the release writes the agent's work again over the `<id>.patch` the failed commit's
			// recovery hint points the caller to, and its later work, or an empty patch where it undid the run's, takes
			// the place of the run's.
			const id = laterWork ? "CommitFailedThenChangedThenReleased" : "CommitFailedThenReleased";
			const session = agentSession(async () => {});
			let released: Promise<void> | undefined;
			const run = await startInWorktree(
				id,
				session,
				onRelease =>
					finalizeRun(
						id,
						session,
						() => {
							released = onRelease();
							return released;
						},
						false,
					),
				{ commitFailsAtEnd: true },
			);
			const settled = await run.settled;
			if (laterWork) await Bun.write(run.taskFile, laterWork);
			run.finishRemoval();
			expect(await AgentLifecycleManager.global().release(id)).toBe(true);
			await released;

			expect({
				how,
				resultPatchPath: settled.patchPath,
				commitFailed: settled.error?.includes("the task branch could not be committed") ?? false,
				patch: await run.patch(),
				releasePatch: await run.releasePatch(),
				committed: run.committed,
				events,
			}).toEqual({
				how,
				resultPatchPath: run.patchPath,
				commitFailed: true,
				patch: WORK_PATCH,
				releasePatch,
				committed: [...commits],
				events: [...expectedEvents],
			});
		},
	);

	it("keeps a finished run's patch when the hook of a release that ended before the run's end reaches the run after it", async () => {
		// If this regresses, a hook that reaches the run's thread only after the run's end took the cleanup over (on a
		// worker, one main calls after it answered that end's wait for releases) captures the worktree being removed
		// and writes an empty patch over the run's own, which its caller applies later.
		const id = "FinishedReleasedBeforeEnd";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		const link = hookOverLink();
		const run = await startInWorktree(id, session, async onRelease => {
			const releasing = AgentLifecycleManager.global().release(id);
			await finalizeRun(id, session, link.over(onRelease), false);
			disposing.resolve();
			expect(await releasing).toBe(true);
		});
		const firstEnd = await run.firstEnd;
		if (!link.ran) throw new Error("Expected the refused adoption to call the run's release hook");
		link.deliver();
		await link.started;
		run.finishRemoval();
		const settled = await run.settled;
		await Promise.allSettled([link.ran]);

		expect({
			patch: await run.patch(),
			committed: run.committed,
			events,
			firstEnd,
			error: settled.error,
			worktreeLeft: existsSync(run.worktree),
		}).toEqual({
			patch: WORK_PATCH,
			committed: [],
			events: ["capture", "cleanup"],
			firstEnd: "removal started",
			error: undefined,
			worktreeLeft: false,
		});
	});

	it("keeps a cut-off run's work when a release that refused its adoption ended before the run's end, whose wait for releases the hook's call reaches first", async () => {
		// If this regresses, on a worker a release that refused the adoption ends before the run's end reads it, and
		// that end, finding no release in flight, takes the cleanup over before the hook main called meanwhile reaches
		// the run's thread: the late hook then finds the cleanup taken, and the cut-off run's work is in no patch and on
		// no task branch.
		const id = "CutOffReleasedBeforeEnd";
		const disposing = Promise.withResolvers<void>();
		const session = agentSession(() => disposing.promise);
		const link = hookOverLink();
		const lifecycle = AgentLifecycleManager.global();
		// On a worker the run's end waits for releases with a call to main, whose answer comes on the ordered link the
		// hook's call took before it.
		lifecycle.whenReleased = agentId => {
			link.deliver();
			return link.started.then(() => AgentLifecycleManager.prototype.whenReleased.call(lifecycle, agentId));
		};
		try {
			const run = await startInWorktree(
				id,
				session,
				async onRelease => {
					const releasing = lifecycle.release(id);
					await finalizeRun(id, session, link.over(onRelease), true);
					disposing.resolve();
					expect(await releasing).toBe(true);
				},
				{ aborted: true },
			);
			const firstEnd = await run.firstEnd;
			if (!link.ran) throw new Error("Expected the refused adoption to call the run's release hook");
			link.deliver();
			await link.started;
			run.finishRemoval();
			const settled = await run.settled;
			await Promise.allSettled([link.ran]);

			expect({
				patch: await run.patch(),
				committed: run.committed,
				events,
				firstEnd,
				aborted: settled.aborted ?? false,
				worktreeLeft: existsSync(run.worktree),
			}).toEqual({
				patch: WORK_PATCH,
				committed: [WORK_PATCH],
				events: ["capture", "commit", "cleanup"],
				firstEnd: "removal started",
				aborted: true,
				worktreeLeft: false,
			});
		} finally {
			Reflect.deleteProperty(lifecycle, "whenReleased");
		}
	});

	it("removes the worktree at the run's end when no release is asked for or in flight and nothing adopts the agent", async () => {
		// Control: with no release, the run's end removes the worktree before it returns, as before.
		const id = "EndedWithoutRelease";
		const session = agentSession(async () => {});
		const run = await startInWorktree(id, session, async () => {
			expect(AgentRegistry.global().unregister(id)).toBe(true);
		});
		const firstEnd = await run.firstEnd;
		run.finishRemoval();
		const settled = await run.settled;

		expect({
			patch: await run.patch(),
			events,
			firstEnd,
			error: settled.error,
			worktreeLeft: existsSync(run.worktree),
			handedOn: run.handedOn.length,
		}).toEqual({
			patch: WORK_PATCH,
			events: ["capture", "cleanup"],
			firstEnd: "removal started",
			error: undefined,
			worktreeLeft: false,
			handedOn: 0,
		});
	});
});
