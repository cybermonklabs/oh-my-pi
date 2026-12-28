/**
 * Where an isolated run keeps its baseline (the parent checkout's uncommitted change), and that it goes: a private dir
 * beside the workspace's task-isolation dir, outside what a retained workspace moves, that every cleanup removes,
 * whatever the caller's release hook does, tried again when a removal fails, and that `omp worktree clear` removes
 * once no live run owns the task-isolation dir.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { writeIsolationOwner } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import {
	nativeWorkspace,
	type OpenWorkspace,
	runIsolatedSubprocess,
	vacateIsolationSlot,
} from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { taskIsolationBaseDir } from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { createSessionDefaults } from "../helpers/session-defaults";

afterEach(() => {
	vi.restoreAllMocks();
});

/** The parent checkout's uncommitted change, which every baseline of it holds. */
const MARKER = "an uncommitted line of the parent checkout, kept private";
/** Set in the child process of the kill row: the root of that row's fixture. */
const CHILD_ROOT = Bun.env.OMP_TEST_ISOLATION_BASELINE_CHILD;
const CHILD_ROW = "runs an isolated agent in a child process until the parent kills it";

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

function baseOptions(id: string, keepAlive: boolean, onRelease?: () => Promise<void>) {
	return {
		cwd: "/repo",
		agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" as const },
		task: "Do work",
		index: 0,
		id,
		keepAlive,
		onRelease,
	};
}

/** A git checkout at `dir` whose README.md carries {@link MARKER} uncommitted. */
async function dirtyCheckout(dir: string): Promise<void> {
	const git = (...args: string[]) => {
		const run = Bun.spawnSync(["git", ...args], { cwd: dir, stdin: "ignore", stderr: "pipe" });
		if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
	};
	await fs.mkdir(dir, { recursive: true });
	git("init", "-q");
	await Bun.write(path.join(dir, "README.md"), "seed\n");
	git("add", "README.md");
	git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-q", "-m", "seed");
	await Bun.write(path.join(dir, "README.md"), `seed\n${MARKER}\n`);
}

/**
 * A dirty checkout, and a task-isolation dir for its runs in a worktrees dir of its own, where `omp worktree clear`
 * finds what the runs leave once `OMP_WORKTREE_DIR` names it.
 */
async function fixture(scratch: TempDir): Promise<{ repo: string; worktrees: string; baseDir: string }> {
	const repo = scratch.join("repo");
	const worktrees = scratch.join("wt");
	const baseDir = path.join(worktrees, "tslot");
	await dirtyCheckout(repo);
	await fs.mkdir(baseDir, { recursive: true });
	return { repo, worktrees, baseDir };
}

/** A baseline dir: its mode, and each file's mode and whether it holds {@link MARKER}. */
interface BaselineDir {
	mode: number;
	files: { mode: number; holdsMarker: boolean }[];
}

/** The baseline dirs beside the task-isolation dir `baseDir`, named `<baseDir>.baseline-XXXXXX`. */
async function baselinesBeside(baseDir: string): Promise<BaselineDir[]> {
	const parent = path.dirname(baseDir);
	const prefix = `${path.basename(baseDir)}.baseline-`;
	const names = (await fs.readdir(parent).catch(() => [])).filter(name => name.startsWith(prefix));
	return Promise.all(
		names.map(async name => {
			const dir = path.join(parent, name);
			const files = await Promise.all(
				(await fs.readdir(dir)).map(async file => ({
					mode: (await fs.stat(path.join(dir, file))).mode & 0o777,
					holdsMarker: (await Bun.file(path.join(dir, file)).text()).includes(MARKER),
				})),
			);
			return { mode: (await fs.stat(dir)).mode & 0o777, files };
		}),
	);
}

/** One private baseline dir holding one private file of the parent checkout's uncommitted change. */
const ONE_PRIVATE_BASELINE: BaselineDir[] = [{ mode: 0o700, files: [{ mode: 0o600, holdsMarker: true }] }];

/** The files under `dir` that hold {@link MARKER}, by path from `root`. */
async function filesHoldingMarker(dir: string, root = dir): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) found.push(...(await filesHoldingMarker(file, root)));
		else if (entry.isFile() && (await fs.readFile(file)).includes(MARKER)) found.push(path.relative(root, file));
	}
	return found;
}

/** The baseline dirs beside a task-isolation dir, and the files in that dir that hold {@link MARKER}. */
interface BaselinesOf {
	beside: BaselineDir[];
	inSlot: string[];
}

/**
 * Where the run whose task-isolation dir is `baseDir` keeps its baseline: the baseline dirs beside that dir, and the
 * files in it that hold {@link MARKER} (a checkout workspace's dir is the checkout itself, so none should).
 */
async function baselinesOf(baseDir: string): Promise<BaselinesOf> {
	return { beside: await baselinesBeside(baseDir), inSlot: await filesHoldingMarker(baseDir) };
}

/** What a retained checkout workspace's task-isolation dir held as it moved, and where it moved to. */
interface Retained {
	carried?: string[];
	slot?: string;
}

/**
 * A workspace that is the checkout `repo` itself, with task-isolation dir `baseDir`, which it marks as this process's
 * when it opens. Its cleanup removes nothing, so what `baseDir` and the dirs beside it hold after a run is what the run
 * itself left. Its retain moves `baseDir` aside as a native workspace's does; `retained` gets the files holding
 * {@link MARKER} the move carried, and where it went.
 */
function checkoutWorkspace(repo: string, baseDir: string, retained: Retained): OpenWorkspace {
	return async (_repoRoot, agentId) => {
		await writeIsolationOwner(baseDir, agentId);
		return {
			dir: repo,
			baseDir,
			retain: async () => {
				retained.carried = await filesHoldingMarker(baseDir);
				retained.slot = await vacateIsolationSlot(baseDir);
				return { dir: repo, sidecarOk: true };
			},
			cleanup: async () => {},
		};
	};
}

/** Registers agent `id` and finishes its run kept alive, as `runSubprocess` does for an isolated agent. */
async function finishKeptAlive(options: executorModule.ExecutorOptions): Promise<SingleResult> {
	const session = { ...createSessionDefaults(), dispose: async () => {} } as unknown as AgentSession;
	AgentRegistry.global().register({
		id: options.id,
		displayName: options.id,
		kind: "sub",
		session,
		sessionFile: `/tmp/${options.id}.jsonl`,
		status: "running",
	});
	await executorModule.finalizeSubagentLifecycle({
		id: options.id,
		session,
		aborted: false,
		keepAlive: true,
		isolated: true,
		agentIdleTtlMs: 0,
		reviveSession: async () => session,
		onRelease: options.onRelease,
	});
	return result(options.id);
}

/**
 * Makes the first `failures` removals of a baseline dir fail with EBUSY, as a file another process holds open makes
 * them fail, and counts the failures it injected: a row that expects them reads UNKNOWN unless all of them happened.
 * Both names count: `<task-isolation dir>.baseline-XXXXXX` and the earlier `.omp-baseline-XXXXXX` inside that dir.
 */
function failBaselineRemovals(failures: number): { injected: number } {
	const counts = { injected: 0 };
	const realRm = fs.rm.bind(fs);
	vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
		if (
			typeof target === "string" &&
			/\.(omp-)?baseline-/.test(path.basename(target)) &&
			counts.injected < failures
		) {
			counts.injected++;
			throw Object.assign(new Error(`EBUSY: resource busy or locked, rm '${target}'`), { code: "EBUSY" });
		}
		return realRm(target, options);
	});
	return counts;
}

/** The paths the runner's warnings say it could not remove a baseline at. */
function baselineWarnings(): () => unknown[] {
	const warn = vi.spyOn(logger, "warn");
	return () =>
		warn.mock.calls
			.filter(([message]) => String(message).includes("baseline could not be removed"))
			.map(([, context]) => (context as { path?: unknown } | undefined)?.path);
}

/** Runs `fn` with `OMP_WORKTREE_DIR` naming `dir`, as `omp worktree clear` reads it. */
async function withWorktreesDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
	const previous = process.env.OMP_WORKTREE_DIR;
	process.env.OMP_WORKTREE_DIR = dir;
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = previous;
	}
}

// If this regresses, a process that dies while an isolated run is open leaves the parent checkout's uncommitted
// change on disk where nothing removes it, or `omp worktree clear` removes a live run's baseline under it.
it.skipIf(CHILD_ROOT !== undefined)(
	"keeps a live run's baseline from `omp worktree clear`, and lets it remove a killed run's",
	async () => {
		using scratch = TempDir.createSync("@omp-isolation-baseline-kill-");
		const root = scratch.absolute();
		const repo = path.join(root, "repo");
		const tmp = path.join(root, "tmp");
		const worktrees = path.join(root, "worktrees");
		await dirtyCheckout(repo);
		await fs.mkdir(tmp);
		const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", CHILD_ROW], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env: { ...process.env, OMP_TEST_ISOLATION_BASELINE_CHILD: root },
			stdout: "pipe",
			stderr: "pipe",
		});
		const stderr = new Response(child.stderr).text();
		try {
			await withWorktreesDir(worktrees, async () => {
				const signal = /^BASELINE_KEPT (.+)$/m;
				let stdout = "";
				const decoder = new TextDecoder();
				for await (const chunk of child.stdout) {
					stdout += decoder.decode(chunk, { stream: true });
					if (signal.test(stdout)) break;
				}
				const baseDir = signal.exec(stdout)?.[1];
				if (baseDir === undefined) {
					throw new Error(`UNKNOWN: the child never kept a baseline\n${stdout}\n${(await stderr).slice(-4_000)}`);
				}
				// `clear` first: the baseline read after it is the one `clear` left.
				const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
				const live = {
					baseDir: baseDir === taskIsolationBaseDir(repo, "BaselineKill"),
					cleared,
					baselines: await baselinesBeside(baseDir),
					// The checkout itself (`m`) holds the uncommitted change; nothing else in the slot may.
					inSlot: (await filesHoldingMarker(baseDir)).filter(file => !file.startsWith(`m${path.sep}`)),
					inTemp: await filesHoldingMarker(tmp),
				};
				child.kill("SIGKILL");
				await child.exited;
				const afterKill = {
					cleared: await clearWorktrees({ all: false, dryRun: false, json: true }),
					baseDirLeft: await fs.stat(baseDir).then(
						() => true,
						() => false,
					),
					baselines: await baselinesBeside(baseDir),
					inTemp: await filesHoldingMarker(tmp),
				};
				// The row: while the run is open, its baseline is one private file in a dir beside its task-isolation
				// dir, nowhere else, and `omp worktree clear` leaves it; once its process is killed, `clear` removes both.
				expect({ live, afterKill }).toEqual({
					live: {
						baseDir: true,
						cleared: { removed: 0, failed: 0 },
						baselines: ONE_PRIVATE_BASELINE,
						inSlot: [],
						inTemp: [],
					},
					afterKill: { cleared: { removed: 2, failed: 0 }, baseDirLeft: false, baselines: [], inTemp: [] },
				});
			});
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
			await child.exited;
		}
	},
	90_000,
);

// The kill row's child process: it keeps its run open, its baseline taken, until the parent kills it.
it.skipIf(CHILD_ROOT === undefined)(
	CHILD_ROW,
	async () => {
		const root = CHILD_ROOT!;
		const repo = path.join(root, "repo");
		process.env.OMP_WORKTREE_DIR = path.join(root, "worktrees");
		process.env.TMPDIR = path.join(root, "tmp");
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(() => {
			process.stdout.write(`BASELINE_KEPT ${taskIsolationBaseDir(repo, "BaselineKill")}\n`);
			return Promise.withResolvers<SingleResult>().promise;
		});
		const settled = await runIsolatedSubprocess({
			baseOptions: baseOptions("BaselineKill", false),
			context: { repoRoot: repo },
			openWorkspace: nativeWorkspace(natives.IsoBackendKind.Rcopy),
			agentId: "BaselineKill",
			mergeMode: "patch",
			artifactsDir: path.join(root, "artifacts"),
			buildFailureResult: error => ({ ...result("BaselineKill"), exitCode: 1, error: String(error) }),
		});
		throw new Error(`the run ended before the parent killed the child: ${JSON.stringify(settled)}`);
	},
	90_000,
);

describe.skipIf(CHILD_ROOT !== undefined)("an isolated run's baseline at its end", () => {
	// If this regresses, a run's end leaves the parent checkout's uncommitted change on disk, in a dir only `omp worktree
	// clear` removes, readable by other accounts while the run is open, or moved with a retained workspace.
	it.each([
		{ name: "a one-shot run", id: "BaselineOneShot", retains: false },
		{ name: "a run whose workspace is retained", id: "BaselineRetained", retains: true },
	])("keeps the baseline of $name private, and removes it at the run's end", async ({ id, retains }) => {
		using scratch = TempDir.createSync("@omp-isolation-baseline-cleanup-");
		const { repo, baseDir } = await fixture(scratch);
		// A file where the artifacts dir should be: the patch cannot be written, so the run retains its workspace.
		const artifactsDir = scratch.join("artifacts");
		await (retains ? Bun.write(artifactsDir, "") : fs.mkdir(artifactsDir));
		let duringRun: BaselinesOf | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			duringRun = await baselinesOf(baseDir);
			return result(options.id);
		});
		const retained: Retained = {};
		const previousUmask = process.umask(0);
		let settled: SingleResult;
		try {
			settled = await runIsolatedSubprocess({
				baseOptions: baseOptions(id, false),
				context: { repoRoot: repo },
				openWorkspace: checkoutWorkspace(repo, baseDir, retained),
				agentId: id,
				mergeMode: "patch",
				artifactsDir,
				buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
			});
		} finally {
			process.umask(previousUmask);
		}
		// The row: with no umask to narrow it, the baseline is one file only this account can read, in a dir only it can
		// list, beside the task-isolation dir; a retained workspace's move carries none of it; none is left once the run
		// ends.
		expect({
			retainedError: settled.error?.includes("artifacts") ?? false,
			duringRun,
			carried: retained.carried,
			afterRun: await baselinesOf(baseDir),
		}).toEqual({
			retainedError: retains,
			duringRun: { beside: ONE_PRIVATE_BASELINE, inSlot: [] },
			carried: retains ? [] : undefined,
			afterRun: { beside: [], inSlot: [] },
		});
	});

	// If this regresses, a parked agent's release leaves its baseline on disk until `omp worktree clear` runs.
	it("keeps a parked agent's baseline until its release, and removes it then", async () => {
		const id = "BaselineParked";
		using scratch = TempDir.createSync("@omp-isolation-baseline-parked-");
		const { repo, baseDir } = await fixture(scratch);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(finishKeptAlive);
		const settled = await runIsolatedSubprocess({
			baseOptions: baseOptions(id, true),
			context: { repoRoot: repo },
			openWorkspace: checkoutWorkspace(repo, baseDir, {}),
			agentId: id,
			mergeMode: "patch",
			artifactsDir: scratch.path(),
			buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
		});
		await AgentLifecycleManager.global().park(id);
		const whileParked = {
			status: AgentRegistry.global().get(id)?.status,
			adopted: AgentLifecycleManager.global().has(id),
			baselines: await baselinesOf(baseDir),
		};
		await AgentLifecycleManager.global().release(id);
		expect({ error: settled.error, whileParked, afterRelease: await baselinesOf(baseDir) }).toEqual({
			error: undefined,
			whileParked: { status: "parked", adopted: true, baselines: { beside: ONE_PRIVATE_BASELINE, inSlot: [] } },
			afterRelease: { beside: [], inSlot: [] },
		});
	});

	// If this regresses, a caller whose release hook fails leaves the run's baseline on disk.
	it.each([
		{ name: "a one-shot run", id: "BaselineRefusedOneShot", keepAlive: false },
		{ name: "a parked agent", id: "BaselineRefusedParked", keepAlive: true },
	])("removes the baseline of $name whose caller's release hook rejects", async ({ id, keepAlive }) => {
		using scratch = TempDir.createSync("@omp-isolation-baseline-refused-");
		const { repo, baseDir } = await fixture(scratch);
		let hookCalls = 0;
		const onRelease = async () => {
			hookCalls++;
			throw new Error("the caller's release hook failed");
		};
		let duringRun: BaselinesOf | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			duringRun = await baselinesOf(baseDir);
			return keepAlive ? finishKeptAlive(options) : result(options.id);
		});
		// The run's end may throw with the hook's failure; the row reads the disk either way.
		await runIsolatedSubprocess({
			baseOptions: baseOptions(id, keepAlive, onRelease),
			context: { repoRoot: repo },
			openWorkspace: checkoutWorkspace(repo, baseDir, {}),
			agentId: id,
			mergeMode: "patch",
			artifactsDir: scratch.path(),
			buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
		}).catch(() => undefined);
		if (keepAlive) {
			await AgentLifecycleManager.global().park(id);
			await AgentLifecycleManager.global()
				.release(id)
				.catch(() => undefined);
		}
		// The row: the hook ran and failed, and the baseline went all the same.
		expect({ duringRun, hookCalls, afterRelease: await baselinesOf(baseDir) }).toEqual({
			duringRun: { beside: ONE_PRIVATE_BASELINE, inSlot: [] },
			hookCalls: 1,
			afterRelease: { beside: [], inSlot: [] },
		});
	});
});

describe.skipIf(CHILD_ROOT !== undefined)("an isolated run's baseline whose removal fails", () => {
	// If this regresses, one removal that fails for a moment (a file another process holds open) leaves the parent
	// checkout's uncommitted change on disk after the run.
	it("removes the baseline on a retry when its first removal fails", async () => {
		const id = "BaselineBusyOnce";
		using scratch = TempDir.createSync("@omp-isolation-baseline-busy-once-");
		const { repo, baseDir } = await fixture(scratch);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => result(options.id));
		const removals = failBaselineRemovals(1);
		const warned = baselineWarnings();
		const settled = await runIsolatedSubprocess({
			baseOptions: baseOptions(id, false),
			context: { repoRoot: repo },
			openWorkspace: checkoutWorkspace(repo, baseDir, {}),
			agentId: id,
			mergeMode: "patch",
			artifactsDir: scratch.path(),
			buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
		});
		// The row: the one injected failure happened, the retry removed the baseline, and nothing was left to warn of.
		expect({
			error: settled.error,
			injected: removals.injected,
			afterRun: await baselinesOf(baseDir),
			warned: warned(),
		}).toEqual({ error: undefined, injected: 1, afterRun: { beside: [], inSlot: [] }, warned: [] });
	});

	// If this regresses, a retained workspace whose run cannot remove its baseline carries the parent checkout's
	// uncommitted change into the retained dir, or is not retained at all, or the baseline stays on disk for good.
	it.each([
		{ name: "a one-shot run", id: "BaselineBusyOneShot", keepAlive: false },
		{ name: "a parked agent", id: "BaselineBusyParked", keepAlive: true },
	])("retains the workspace of $name without its baseline when every removal fails", async ({ id, keepAlive }) => {
		using scratch = TempDir.createSync("@omp-isolation-baseline-busy-");
		const { repo, worktrees, baseDir } = await fixture(scratch);
		// A file where the artifacts dir should be: the patch cannot be written, so the run retains its workspace.
		const artifactsDir = scratch.join("artifacts");
		await Bun.write(artifactsDir, "");
		let baselineDir: string | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const [name] = (await fs.readdir(worktrees)).filter(entry => entry.startsWith("tslot.baseline-"));
			baselineDir = name === undefined ? undefined : path.join(worktrees, name);
			return keepAlive ? finishKeptAlive(options) : result(options.id);
		});
		const removals = failBaselineRemovals(3);
		const warned = baselineWarnings();
		const retained: Retained = {};
		const settled = await runIsolatedSubprocess({
			baseOptions: baseOptions(id, keepAlive),
			context: { repoRoot: repo },
			openWorkspace: checkoutWorkspace(repo, baseDir, retained),
			agentId: id,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
		});
		const afterRun = {
			retainedError: settled.error?.includes("artifacts") ?? false,
			carried: retained.carried,
			inRetainedSlot: retained.slot === undefined ? undefined : await filesHoldingMarker(retained.slot),
			injected: removals.injected,
			warned: warned(),
			baselines: await baselinesBeside(baseDir),
		};
		if (keepAlive) {
			await AgentLifecycleManager.global().park(id);
			await AgentLifecycleManager.global().release(id);
		}
		const afterRelease = await baselinesBeside(baseDir);
		const cleared = await withWorktreesDir(worktrees, () =>
			clearWorktrees({ all: false, dryRun: false, json: true }),
		);
		// The row: the workspace is retained all the same, and its move carries no baseline; the run's end tried three
		// times, warned with the baseline's path and left it beside the moved dir; a parked agent's release removes it,
		// and otherwise `omp worktree clear` does, since no live run owns its task-isolation dir any more.
		expect({
			afterRun,
			afterRelease,
			cleared,
			afterClear: await baselinesBeside(baseDir),
			retainedSlotKept:
				retained.slot === undefined
					? undefined
					: await fs.stat(retained.slot).then(
							() => true,
							() => false,
						),
		}).toEqual({
			afterRun: {
				retainedError: true,
				carried: [],
				inRetainedSlot: [],
				injected: 3,
				warned: [baselineDir],
				baselines: ONE_PRIVATE_BASELINE,
			},
			afterRelease: keepAlive ? [] : ONE_PRIVATE_BASELINE,
			cleared: { removed: keepAlive ? 0 : 1, failed: 0 },
			afterClear: [],
			retainedSlotKept: true,
		});
	});
});
