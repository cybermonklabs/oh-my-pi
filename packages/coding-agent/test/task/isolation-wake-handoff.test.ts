/**
 * `runIsolatedSubprocess` hands the run's IRC wake hold to a caller that takes it over
 * (`ExecutorOptions.deferIrcWakeRelease`, as `runStructuredSubagent` does) and releases nothing itself, so held peer
 * messages wake the agent only once that caller has merged the run's changes. With no such caller it releases the
 * hold itself at its end, also when its workspace cleanup throws; that throw fails the run only when the run's
 * changes were not captured before it. This test runs the real runner; `structured-subagent.test.ts` covers the
 * caller with the runner mocked.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { nativeWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";

const tempRoots: string[] = [];
const BASELINE = {
	root: { repoRoot: "/repo", headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
	nested: [],
};

afterEach(async () => {
	vi.restoreAllMocks();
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

describe("isolated run's IRC wake hold", () => {
	it("goes to a caller that takes it over, and wakes the agent only when that caller releases it", async () => {
		// If this regresses, an isolated run releases its held peer messages itself as it returns, before its caller
		// (a structured subagent's parent) merges the run's patch: a woken turn writes the worktree while the merge runs.
		const id = "WakeHandOff";
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-wake-"));
		tempRoots.push(artifactsDir);
		// The run keeps its baseline in the workspace's task-isolation dir, the dir holding `mergedDir`.
		const slot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-slot-"));
		tempRoots.push(slot);
		const events: string[] = [];
		vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
			mergedDir: path.join(slot, "m"),
			backend: natives.IsoBackendKind.Rcopy,
			fellBack: false,
			fallbackReason: null,
		});
		vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(BASELINE);
		vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "diff --git a/task.txt b/task.txt\n+work\n",
			nestedPatches: [],
		});
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			// The run holds peer messages back while it runs; the hold is released by whoever owns it at the end.
			options.deferIrcWakeRelease?.(() => events.push("wakes released"));
			return result(options.id);
		});
		let handedOver: (() => void) | undefined;

		const settled = await runIsolatedSubprocess({
			baseOptions: {
				cwd: "/repo",
				agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
				task: "Do work",
				index: 0,
				id,
				keepAlive: false,
				deferIrcWakeRelease: release => {
					events.push("handed over");
					handedOver = release;
				},
			},
			context: { repoRoot: "/repo" },
			openWorkspace: nativeWorkspace(undefined),
			agentId: id,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
		});

		expect(settled.error).toBeUndefined();
		// The run returned with the hold still held, handed to the caller.
		expect(events).toEqual(["handed over"]);
		expect(handedOver).toBeDefined();
		events.push("merge");
		handedOver?.();
		expect(events).toEqual(["handed over", "merge", "wakes released"]);
	});

	/**
	 * Runs `id` through the real runner with no caller that takes the wake hold over. Its subagent ends with
	 * `exitCode` (a failed run's changes are not captured), and its workspace cleanup rejects as `cleanupIsolation`'s
	 * `fs.rm` does on a directory the run left read-only. The workspace is `<artifacts>/slot/m`: the runner keeps the
	 * run's baseline in its task-isolation dir, `<artifacts>/slot`, which must exist.
	 */
	async function runWithFailingCleanup(id: string, exitCode: number) {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-wake-"));
		tempRoots.push(artifactsDir);
		const events: string[] = [];
		await fs.mkdir(path.join(artifactsDir, "slot", "m"), { recursive: true });
		vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
			mergedDir: path.join(artifactsDir, "slot", "m"),
			backend: natives.IsoBackendKind.Rcopy,
			fellBack: false,
			fallbackReason: null,
		});
		vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(BASELINE);
		vi.spyOn(worktreeModule, "cleanupIsolation").mockRejectedValue(
			Object.assign(new Error("EACCES: permission denied, rmdir 'locked'"), { code: "EACCES" }),
		);
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "diff --git a/task.txt b/task.txt\n+work\n",
			nestedPatches: [],
		});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			options.deferIrcWakeRelease?.(() => events.push("wakes released"));
			return { ...result(options.id), exitCode };
		});
		const run = runIsolatedSubprocess({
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
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
		});
		return { run, events, warn };
	}

	it("is released when the workspace cleanup throws after the run's changes were captured, and the run keeps its result", async () => {
		// If this regresses, a cleanup that rejects either skips the release (the agent keeps its held peer messages for
		// good, owes them a turn, and never parks) or turns a successful run whose patch the caller already holds into a
		// failure.
		const { run, events, warn } = await runWithFailingCleanup("WakeCleanupThrow", 0);

		const settled = await run;

		expect(settled.exitCode).toBe(0);
		expect(settled.error).toBeUndefined();
		// Captured before the cleanup ran: the caller holds the patch.
		const patchPath = settled.patchPath;
		if (patchPath === undefined) throw new Error("the run returned no patch");
		expect(await fs.readFile(patchPath, "utf8")).toContain("+work");
		expect(warn).toHaveBeenCalledWith(
			"Isolated task cleanup failed; its workspace was left",
			expect.objectContaining({
				agentId: "WakeCleanupThrow",
				path: expect.stringMatching(/[\\/]slot[\\/]m$/),
			}),
		);
		expect(events).toEqual(["wakes released"]);
	});

	it("is released when the workspace cleanup throws before the run's changes were captured, and the run fails naming what was kept", async () => {
		// A failed run's changes are not captured: what the cleanup left is their only copy, so the run must not end
		// as if nothing were lost.
		const { run, events } = await runWithFailingCleanup("WakeCleanupLoses", 1);

		await expect(run).rejects.toThrow(/what it left of the workspace is kept at \S*[\\/]slot[\\/]m: EACCES/);
		expect(events).toEqual(["wakes released"]);
	});
});
