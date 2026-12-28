/**
 * What `runIsolatedSubprocess` does with its workspace when the cleanup its end takes over fails (`cleanupIsolation`'s
 * `fs.rm` on a directory the run left read-only). It moves what the cleanup left out of the id's slot, so a later
 * launch of the id neither deletes it nor fails on it again. A run whose changes were captured keeps its outcome, and
 * the summary its parent reads names the kept path; a run whose changes were not captured fails with an error that
 * names it, or, when its cleanup goes on after its result (a failed run's end does not wait for the cleanup it
 * deferred), the log names it. When the move out of the slot fails too, the path named is the slot's, with both
 * errors. A capture that writes some patch files but not all keeps the workspace out of the cleanup altogether.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	type IsolationWorkspace,
	nativeWorkspace,
	runIsolatedSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { type SingleResult, taskToolRenderer } from "@oh-my-pi/pi-tui/tools/task";
import { createSessionDefaults } from "../helpers/session-defaults";

const BASELINE = {
	root: { repoRoot: "/repo", headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
	nested: [],
};
/** The run's work in its workspace, which only the workspace holds when the run's changes were not captured. */
const WORK = "the run's work\n";
/** The line of the run's summary that names the kept workspace, up to the path. */
const LEFTOVER_NOTICE =
	"<system-notification>The isolated workspace could not be removed after the run's changes were captured; what is left of it is kept at ";
/** Why a `retain` fails in the rows where moving the leftover out of the id's slot fails too. */
const MOVE_FAILURE = "EBUSY: resource busy or locked, rename";

const tempRoots: string[] = [];
/** Directories a row made read-only, made writable again before the temporary roots go. */
const lockedDirs: string[] = [];
const savedWorktreeDir = process.env.OMP_WORKTREE_DIR;

afterEach(async () => {
	vi.restoreAllMocks();
	if (savedWorktreeDir === undefined) delete process.env.OMP_WORKTREE_DIR;
	else process.env.OMP_WORKTREE_DIR = savedWorktreeDir;
	await Promise.all(lockedDirs.splice(0).map(dir => fs.chmod(dir, 0o755).catch(() => undefined)));
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

beforeAll(async () => {
	const theme = await getThemeByName("dark");
	if (!theme) throw new Error("The dark theme did not load.");
	setThemeInstance(theme);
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

async function tempRoot(prefix: string): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempRoots.push(root);
	return root;
}

/**
 * The `m` directory of the one `slot.retained-*` sibling `retainIsolationWorkspace` moved `<root>/slot` to; undefined
 * when there is none, or more than one, so a row that expects one fails rather than reads another.
 */
async function keptWorkspace(root: string): Promise<string | undefined> {
	const kept = (await fs.readdir(root)).filter(name => name.startsWith("slot.retained-"));
	return kept.length === 1 ? path.join(root, kept[0], "m") : undefined;
}

async function exists(file: string): Promise<boolean> {
	return fs.stat(file).then(
		() => true,
		() => false,
	);
}

/** The task tool's rows for `settled`, as the user's terminal shows them, without colour. */
async function renderedRows(settled: SingleResult): Promise<string> {
	const theme = await getThemeByName("dark");
	if (!theme) throw new Error("The dark theme did not load.");
	const component = taskToolRenderer.renderResult(
		{
			content: [{ type: "text", text: "" }],
			details: { projectAgentsDir: null, results: [settled], totalDurationMs: 1 },
		},
		{ expanded: false, isPartial: false, spinnerFrame: 0 },
		theme,
	);
	return Bun.stripANSI(component.render(400).join("\n"));
}

/**
 * Runs `id` through the real runner, with no caller that takes its wake hold or cleanup over, in a workspace at
 * `<root>/slot/m` (`ensureIsolation`'s layout) that holds the run's work. The subagent ends with `exitCode` (a failed
 * run's changes are not captured), after handing over `deferred` as the cleanup it left going on when given. The
 * workspace cleanup rejects; `retain` is the real one, which moves `<root>/slot` to a `slot.retained-*` sibling, or,
 * given `variant.retainFailure`, one that rejects with it and moves nothing. Given `variant.releasedWith`, the agent
 * is kept alive and registered with that session, and a release of it starts before the run ends and stays in flight
 * while the session's dispose does; the run's finalize is cut off, so nothing calls its release hook. `released` is
 * that release, and `handedOn` the last completion the run handed its caller (`onCleanupDeferred`).
 */
async function runWithFailingCleanup(
	id: string,
	exitCode: number,
	deferred?: Promise<void>,
	variant: { retainFailure?: Error; releasedWith?: AgentSession } = {},
) {
	const root = await tempRoot("omp-isolation-leftover-");
	const slot = path.join(root, "slot");
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(artifactsDir);
	await Bun.write(path.join(slot, "m", "work.txt"), WORK);
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
		mergedDir: path.join(slot, "m"),
		backend: natives.IsoBackendKind.Rcopy,
		fellBack: false,
		fallbackReason: null,
	});
	vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(BASELINE);
	vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
		rootPatch: "diff --git a/work.txt b/work.txt\n+work\n",
		nestedPatches: [],
	});
	const cleanup = vi
		.spyOn(worktreeModule, "cleanupIsolation")
		.mockRejectedValue(
			Object.assign(new Error(`EACCES: permission denied, rmdir '${slot}/m/locked'`), { code: "EACCES" }),
		);
	const lateFailure = Promise.withResolvers<Record<string, unknown> | undefined>();
	const warn = vi.spyOn(logger, "warn").mockImplementation((message, context) => {
		if (message === "Deferred cleanup failed") lateFailure.resolve(context);
	});
	let released: Promise<boolean> | undefined;
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		if (deferred) options.onCleanupDeferred?.(deferred);
		if (variant.releasedWith) {
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session: variant.releasedWith,
				sessionFile: path.join(root, `${id}.jsonl`),
				status: "running",
			});
			released = AgentLifecycleManager.global().release(id);
		}
		return { ...result(options.id), exitCode };
	});
	let handedOn: Promise<void> | undefined;
	const run = runIsolatedSubprocess({
		baseOptions: {
			cwd: "/repo",
			agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
			task: "Do work",
			index: 0,
			id,
			keepAlive: variant.releasedWith !== undefined,
			onCleanupDeferred: completion => {
				handedOn = completion;
			},
		},
		context: { repoRoot: "/repo" },
		openWorkspace: async (repoRoot, agentId) => {
			const opened = await nativeWorkspace(undefined)(repoRoot, agentId);
			return variant.retainFailure ? { ...opened, retain: () => Promise.reject(variant.retainFailure) } : opened;
		},
		agentId: id,
		mergeMode: "patch",
		artifactsDir,
		buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
	});
	return {
		run,
		root,
		slot,
		cleanup,
		warn,
		lateFailure: lateFailure.promise,
		released: () => released,
		handedOn: () => handedOn,
	};
}

describe("an isolated run whose workspace cleanup fails", () => {
	it.each([
		["the run left no cleanup going on", false],
		["the run waited for the cleanup it deferred", true],
	])(
		"keeps a captured run's outcome and names where the workspace is kept to its parent and its user (%s)",
		async (_label, deferred) => {
			// If this regresses, the parent of a run that succeeded, and the user, read nothing of the workspace its
			// cleanup left: the path goes only to a log, or, after a deferred cleanup, the cleanup goes on after the
			// result and only its error is logged. Or the leftover stays in the id's slot, where the next launch of the
			// id fails on it again.
			const { run, root, slot } = await runWithFailingCleanup(
				deferred ? "LeftoverCapturedDeferred" : "LeftoverCaptured",
				0,
				deferred ? Promise.resolve() : undefined,
			);

			const settled = await run;

			const summary = formatTaskResultSummary(settled, { totalDurationMs: 1 });
			const kept = await keptWorkspace(root);
			expect({
				exitCode: settled.exitCode,
				error: settled.error,
				patch: settled.patchPath === undefined ? undefined : await Bun.file(settled.patchPath).text(),
				status: /status="([^"]+)"/.exec(summary)?.[1],
				slotVacated: !(await exists(slot)),
				keptWork: kept === undefined ? undefined : await Bun.file(path.join(kept, "work.txt")).text(),
				leftover: settled.isolationLeftover,
				named: kept !== undefined && summary.includes(`${LEFTOVER_NOTICE}${kept}.`),
				userRow: (await renderedRows(settled)).includes("Workspace left at: "),
			}).toEqual({
				exitCode: 0,
				error: undefined,
				patch: "diff --git a/work.txt b/work.txt\n+work\n",
				status: "completed",
				slotVacated: true,
				keptWork: WORK,
				leftover: kept,
				named: true,
				userRow: true,
			});
		},
	);

	it("fails a run with nothing captured, naming where what the cleanup left is kept out of the id's slot", async () => {
		// If this regresses, the error names the id's slot, which the next launch of the id deletes first: the copy the
		// error says is kept, the only one of the failed run's changes, is gone, or that launch fails on it.
		const { run, root, slot } = await runWithFailingCleanup("LeftoverNotCaptured", 1);

		const error = await run.then(
			() => undefined,
			(rejection: unknown) => (rejection instanceof Error ? rejection.message : String(rejection)),
		);

		const kept = await keptWorkspace(root);
		expect({
			named: kept !== undefined && error?.includes(`what it left of the workspace is kept at ${kept}: EACCES`),
			slotVacated: !(await exists(slot)),
			keptWork: kept === undefined ? undefined : await Bun.file(path.join(kept, "work.txt")).text(),
		}).toEqual({ named: true, slotVacated: true, keptWork: WORK });
	});

	it("keeps a failed run's leftover out of the id's slot, and logs where, when its cleanup goes on after the result", async () => {
		// A failed run's end does not wait for the cleanup the run deferred (owner jobs, shutdown hooks), so its result
		// goes first and its own cleanup goes on after it. If this regresses, a cleanup there that fails leaves the
		// failed run's changes in the id's slot, where the next launch of the id deletes them, and its log names no path.
		const ownerJobs = Promise.withResolvers<void>();
		const { run, root, slot, cleanup, lateFailure } = await runWithFailingCleanup(
			"LeftoverAfterResult",
			1,
			ownerJobs.promise,
		);

		const settled = await run;
		const cleanupsBeforeOwnerJobs = cleanup.mock.calls.length;
		ownerJobs.resolve();
		const logged = await lateFailure;

		const kept = await keptWorkspace(root);
		expect({
			exitCode: settled.exitCode,
			cleanupsBeforeOwnerJobs,
			slotVacated: !(await exists(slot)),
			keptWork: kept === undefined ? undefined : await Bun.file(path.join(kept, "work.txt")).text(),
			named: kept !== undefined && JSON.stringify(logged).includes(kept),
		}).toEqual({ exitCode: 1, cleanupsBeforeOwnerJobs: 0, slotVacated: true, keptWork: WORK, named: true });
	});

	it("keeps a captured run's outcome and names the slot, with both errors, when moving the leftover out fails too", async () => {
		// If this regresses, a `retain` that rejects turns a run whose patch the caller holds into a failure, or the
		// parent and the log lose the path of what the cleanup left, or one of the two errors.
		const { run, slot, warn } = await runWithFailingCleanup("LeftoverStuckCaptured", 0, undefined, {
			retainFailure: new Error(MOVE_FAILURE),
		});

		const settled = await run;

		const summary = formatTaskResultSummary(settled, { totalDurationMs: 1 });
		const workspace = path.join(slot, "m");
		const warned = warn.mock.calls.find(
			([message]) => message === "Isolated task cleanup failed; its workspace was left",
		);
		expect({
			exitCode: settled.exitCode,
			error: settled.error,
			status: /status="([^"]+)"/.exec(summary)?.[1],
			leftover: settled.isolationLeftover,
			named: summary.includes(`${LEFTOVER_NOTICE}${workspace}.`),
			keptWork: await Bun.file(path.join(workspace, "work.txt")).text(),
			warned: warned?.[1],
		}).toEqual({
			exitCode: 0,
			error: undefined,
			status: "completed",
			leftover: workspace,
			named: true,
			keptWork: WORK,
			warned: expect.objectContaining({
				path: workspace,
				error: expect.stringContaining("EACCES"),
				retainError: MOVE_FAILURE,
			}),
		});
	});

	it("fails a run with nothing captured naming the slot, with both errors, when moving the leftover out fails too", async () => {
		// If this regresses, the run fails with the move's error alone: no path of the only copy of the run's changes,
		// and no word of the cleanup that failed first.
		const { run, slot } = await runWithFailingCleanup("LeftoverStuckNotCaptured", 1, undefined, {
			retainFailure: new Error(MOVE_FAILURE),
		});

		const error = await run.then(
			() => undefined,
			(rejection: unknown) => (rejection instanceof Error ? rejection.message : String(rejection)),
		);

		const workspace = path.join(slot, "m");
		expect({
			named: error?.includes(`what it left of the workspace is kept at ${workspace}: EACCES`),
			moveFailure: error?.includes(MOVE_FAILURE),
			keptWork: await Bun.file(path.join(workspace, "work.txt")).text(),
		}).toEqual({ named: true, moveFailure: true, keptWork: WORK });
	});

	it("logs the slot, with both errors, when a failed run's late cleanup and the move out of the slot both fail", async () => {
		// If this regresses, the log of a cleanup that goes on after a failed run's result says only the move's error:
		// no path of the only copy of the run's changes.
		const ownerJobs = Promise.withResolvers<void>();
		const { run, slot, lateFailure } = await runWithFailingCleanup("LeftoverStuckAfterResult", 1, ownerJobs.promise, {
			retainFailure: new Error(MOVE_FAILURE),
		});

		const settled = await run;
		ownerJobs.resolve();
		const logged = JSON.stringify(await lateFailure);

		const workspace = path.join(slot, "m");
		expect({
			exitCode: settled.exitCode,
			named: logged.includes(`what it left of the workspace is kept at ${workspace}: EACCES`),
			moveFailure: logged.includes(MOVE_FAILURE),
		}).toEqual({ exitCode: 1, named: true, moveFailure: true });
	});

	it.each([0, 1])(
		"keeps the leftover out of the id's slot, and logs where, when the run's end cleans up after a release in flight (exit %s)",
		async exitCode => {
			// A release that ends the agent before the run finalizes (its session still starting, so no adoption and no
			// hook) leaves the cleanup to the run's end once that release is over, after the result. If this regresses,
			// a cleanup there that fails leaves the workspace in the id's slot, where the next launch of the id deletes
			// it, and the log names no path.
			const disposing = Promise.withResolvers<void>();
			const session = { ...createSessionDefaults(), dispose: () => disposing.promise } as unknown as AgentSession;
			const { run, root, slot, cleanup, warn, released, handedOn } = await runWithFailingCleanup(
				`LeftoverAfterRelease${exitCode}`,
				exitCode,
				undefined,
				{ releasedWith: session },
			);

			const settled = await run;
			const cleanupsBeforeRelease = cleanup.mock.calls.length;
			const completion = handedOn();
			disposing.resolve();
			await released();
			await completion;

			const kept = await keptWorkspace(root);
			expect({
				exitCode: settled.exitCode,
				cleanupsBeforeRelease,
				handedOn: completion !== undefined,
				slotVacated: !(await exists(slot)),
				keptWork: kept === undefined ? undefined : await Bun.file(path.join(kept, "work.txt")).text(),
				named: kept !== undefined && JSON.stringify(warn.mock.calls).includes(kept),
			}).toEqual({
				exitCode,
				cleanupsBeforeRelease: 0,
				handedOn: true,
				slotVacated: true,
				keptWork: WORK,
				named: true,
			});
		},
	);

	it("lets a second launch of the id run, and keeps what the first launch's failed cleanup left", async () => {
		// The real slot: `ensureIsolation` removes the id's slot before it opens a workspace there. If this regresses,
		// the second launch fails on the same read-only directory, or deletes the only copy of the first run's changes.
		if (process.getuid?.() === 0) {
			throw new Error("This row needs a user that a read-only directory stops; root is not.");
		}
		const root = await tempRoot("omp-isolation-relaunch-");
		const repoRoot = path.join(root, "main");
		await initRepository(repoRoot);
		const worktrees = path.join(root, "wt");
		process.env.OMP_WORKTREE_DIR = worktrees;
		const id = "LeftoverRelaunch";
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(BASELINE);
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		let launches = 0;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			if (launches++ > 0) return result(options.id);
			// The first run fails, and leaves its work in a directory nobody can write: the cleanup cannot remove it.
			const locked = path.join(options.worktree ?? "", "locked");
			await Bun.write(path.join(locked, "work.txt"), WORK);
			await fs.chmod(locked, 0o555);
			lockedDirs.push(locked);
			return { ...result(options.id), exitCode: 1 };
		});
		const launch = () =>
			runIsolatedSubprocess({
				baseOptions: {
					cwd: repoRoot,
					agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
					task: "Do work",
					index: 0,
					id,
					keepAlive: false,
				},
				context: { repoRoot },
				openWorkspace: nativeWorkspace(natives.IsoBackendKind.Rcopy),
				agentId: id,
				mergeMode: "patch",
				artifactsDir: root,
				buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
			});

		const first = await launch().then(
			() => undefined,
			(rejection: unknown) => (rejection instanceof Error ? rejection.message : String(rejection)),
		);
		const kept = /kept at (.+?): /.exec(first ?? "")?.[1];
		if (kept !== undefined) lockedDirs.push(path.join(kept, "locked"));
		const second = await launch();

		const slot = worktreeModule.taskIsolationBaseDir(repoRoot, id);
		expect({
			firstFailedOnCleanup: /EACCES|permission denied/i.test(first ?? ""),
			keptOutsideSlot: kept !== undefined && !kept.startsWith(`${slot}${path.sep}`),
			second: { exitCode: second.exitCode, error: second.error },
			keptWork: kept === undefined ? undefined : await Bun.file(path.join(kept, "locked", "work.txt")).text(),
		}).toEqual({
			firstFailedOnCleanup: true,
			keptOutsideSlot: true,
			second: { exitCode: 0, error: undefined },
			keptWork: WORK,
		});
	});
});

describe("an isolated run whose capture writes one nested patch but not the next", () => {
	it.each(["patch", "branch"] as const)("keeps the workspace out of the cleanup (%s mode)", async mergeMode => {
		// If this regresses, the run's end removes the workspace that is now the only complete copy of the run's
		// changes: the capture removed the nested patch it wrote, and could not write the next one.
		const id = mergeMode === "branch" ? "PartialNestedBranch" : "PartialNestedPatch";
		const root = await tempRoot("omp-isolation-partial-");
		const dir = path.join(root, "workspace");
		await Bun.write(path.join(dir, "changes.txt"), "only copy of the changes");
		// A directory holds the place of the second nested patch file, so it cannot be written.
		await fs.mkdir(path.join(root, `${id}.nested-1-second.patch`));
		const retain = vi.fn(async () => ({ dir, sidecarOk: true }));
		const cleanup = vi.fn(async () => {
			throw new Error("a partial capture must not clean the workspace up");
		});
		// The run keeps its baseline in the workspace's task-isolation dir, the dir holding `dir`.
		const workspace: IsolationWorkspace = { dir, baseDir: root, retain, cleanup };
		const release = vi.fn();
		const delta = {
			rootPatch: "root changes",
			nestedPatches: [
				{ relativePath: "first", patch: "first changes" },
				{ relativePath: "second", patch: "second changes" },
			],
		};
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(BASELINE);
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue(delta);
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({ ...delta, branchName: `omp/task/${id}` });
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			options.deferIrcWakeRelease?.(release);
			return result(id);
		});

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
			openWorkspace: async () => workspace,
			agentId: id,
			mergeMode,
			artifactsDir: root,
			buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
		});

		expect(settled.error).toContain(dir);
		expect(await Bun.file(path.join(root, `${id}.patch`)).text()).toBe("root changes");
		expect(await Bun.file(path.join(root, `${id}.nested-0-first.patch`)).exists()).toBe(false);
		expect(await Bun.file(path.join(dir, "changes.txt")).text()).toBe("only copy of the changes");
		expect(retain).toHaveBeenCalledTimes(1);
		expect(cleanup).toHaveBeenCalledTimes(0);
		expect(release).toHaveBeenCalledTimes(1);
	});
});

/** A Git repository at `dir`, on `main`, with one commit of `lesson.txt`. */
async function initRepository(dir: string): Promise<void> {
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
	await repo.commitCreate("initial", { author: { name: "Test", email: "test@example.com" } });
}
