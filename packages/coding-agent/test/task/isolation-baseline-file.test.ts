/**
 * Where an isolated run keeps its baseline (the parent checkout's uncommitted change), and that it goes: a private dir
 * beside the workspace's task-isolation dir, outside what a retained workspace moves, holding a record of the run that
 * made it from the moment it is named as a baseline dir, that every cleanup removes, whatever the caller's release hook
 * does, tried again when a removal fails, and that the next run of the id and `omp worktree clear` remove once that run
 * is gone or done with it, whoever holds the task-isolation dir by then.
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
import { ISOLATION_OWNER_FILE, writeIsolationOwner } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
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
/** Set in the child process of the kill rows: the root of that row's fixture. */
const CHILD_ROOT = Bun.env.OMP_TEST_ISOLATION_BASELINE_CHILD;
/** Set in the child process of the kill rows: the agent id it runs. */
const CHILD_ID = Bun.env.OMP_TEST_ISOLATION_BASELINE_CHILD_ID ?? "BaselineKill";
const CHILD_ROW = "runs an isolated agent in a child process until the parent kills it";
/** The record a baseline dir holds of the run that made it, beside the baseline: part of the layout these rows read. */
const BASELINE_OWNER_FILE = "owner.json";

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

/** Where a kill row's fixture at `root` keeps its checkout, its temp dir and its worktrees dir, for it and its children. */
function childPaths(root: string): { repo: string; tmp: string; worktrees: string } {
	return { repo: path.join(root, "repo"), tmp: path.join(root, "tmp"), worktrees: path.join(root, "worktrees") };
}

/** A kill row's fixture at `root` ({@link childPaths}): a dirty checkout and an empty temp dir. */
async function childFixture(root: string): Promise<{ repo: string; tmp: string; worktrees: string }> {
	const paths = childPaths(root);
	await dirtyCheckout(paths.repo);
	await fs.mkdir(paths.tmp);
	return paths;
}

/**
 * A baseline dir: its mode, whether it holds the record of the run that made it ({@link BASELINE_OWNER_FILE}), and each
 * other file's mode and whether it holds {@link MARKER}.
 */
interface BaselineDir {
	mode: number;
	owned: boolean;
	files: { mode: number; holdsMarker: boolean }[];
}

/** The baseline dirs beside the task-isolation dir `baseDir`, named `<baseDir>.baseline-XXXXXX`, by path. */
async function baselinePathsBeside(baseDir: string): Promise<string[]> {
	const parent = path.dirname(baseDir);
	const prefix = `${path.basename(baseDir)}.baseline-`;
	const names = (await fs.readdir(parent).catch(() => [])).filter(name => name.startsWith(prefix));
	return names.map(name => path.join(parent, name)).sort();
}

/** The baseline dirs beside the task-isolation dir `baseDir`. */
async function baselinesBeside(baseDir: string): Promise<BaselineDir[]> {
	return Promise.all(
		(await baselinePathsBeside(baseDir)).map(async dir => {
			const names = await fs.readdir(dir);
			const files = await Promise.all(
				names
					.filter(file => file !== BASELINE_OWNER_FILE)
					.map(async file => ({
						mode: (await fs.stat(path.join(dir, file))).mode & 0o777,
						holdsMarker: (await Bun.file(path.join(dir, file)).text()).includes(MARKER),
					})),
			);
			return { mode: (await fs.stat(dir)).mode & 0o777, owned: names.includes(BASELINE_OWNER_FILE), files };
		}),
	);
}

/** One private baseline dir holding one private file of the parent checkout's uncommitted change, and its run's record. */
const ONE_LIVE_BASELINE: BaselineDir[] = [{ mode: 0o700, owned: true, files: [{ mode: 0o600, holdsMarker: true }] }];

/** {@link ONE_LIVE_BASELINE} once its run withdrew its record, being done with it. */
const ONE_WITHDRAWN_BASELINE: BaselineDir[] = [
	{ mode: 0o700, owned: false, files: [{ mode: 0o600, holdsMarker: true }] },
];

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
 * {@link MARKER} the move carried, and where it went. Like a production opener, which makes the slot afresh, each open
 * replaces the marker an earlier launch of the id left with its own launch's.
 */
function checkoutWorkspace(repo: string, baseDir: string, retained: Retained): OpenWorkspace {
	return async (_repoRoot, agentId) => {
		await fs.rm(path.join(baseDir, ISOLATION_OWNER_FILE), { force: true });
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
 * them fail, and the first `recordFailures` removals of the run's record in one ({@link BASELINE_OWNER_FILE}), and
 * counts each kind it injected: a row that expects them reads UNKNOWN unless all of them happened. Both names of a
 * baseline dir count: `<task-isolation dir>.baseline-XXXXXX` and the earlier `.omp-baseline-XXXXXX` inside that dir.
 */
function failBaselineRemovals(failures: number, recordFailures = 0): { injected: number; records: number } {
	const counts = { injected: 0, records: 0 };
	const realRm = fs.rm.bind(fs);
	const baselineDir = /\.(omp-)?baseline-/;
	const busy = (target: string) =>
		Object.assign(new Error(`EBUSY: resource busy or locked, rm '${target}'`), { code: "EBUSY" });
	vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
		if (typeof target === "string") {
			const record =
				path.basename(target) === BASELINE_OWNER_FILE && baselineDir.test(path.basename(path.dirname(target)));
			if (record && counts.records < recordFailures) {
				counts.records++;
				throw busy(target);
			}
			if (baselineDir.test(path.basename(target)) && counts.injected < failures) {
				counts.injected++;
				throw busy(target);
			}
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

/** What `omp worktree clear` removed, and failed to remove. */
interface Cleared {
	removed: number;
	failed: number;
}

/** `omp worktree clear` without `--all`, in the worktrees dir `OMP_WORKTREE_DIR` names. */
function clearOrphans(): Promise<Cleared> {
	return clearWorktrees({ all: false, dryRun: false, json: true });
}

/**
 * What the worktrees dir `dir` holds, apart from the slots' lease files (`<slot>.lock`, `takeIsolationSlot`): a lease
 * file stays once its slot is gone, since a process that opened it could still lock it after it was removed.
 */
async function leftBesideLeaseFiles(dir: string): Promise<string[]> {
	return (await fs.readdir(dir)).filter(name => !name.endsWith(".lock"));
}

/** Whether `file` is there; `false` for none. */
async function onDisk(file: string | undefined): Promise<boolean> {
	if (file === undefined) return false;
	return fs.stat(file).then(
		() => true,
		() => false,
	);
}

/** A child process running agent `id`'s isolated run in the kill rows' fixture ({@link CHILD_ROW}). */
interface ChildRun {
	/** The run's task-isolation dir, once the run has kept its baseline; rejects when the child never says so. */
	slot: Promise<string>;
	/** Kills the child, unless it already exited, and waits for its exit. */
	kill(): Promise<void>;
}

/** Starts {@link CHILD_ROW} as agent `id` in a child process, in the fixture at `root` ({@link childFixture}). */
function startChildRun(root: string, id: string): ChildRun {
	const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", CHILD_ROW], {
		cwd: path.resolve(import.meta.dir, "../.."),
		env: { ...process.env, OMP_TEST_ISOLATION_BASELINE_CHILD: root, OMP_TEST_ISOLATION_BASELINE_CHILD_ID: id },
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = new Response(child.stderr).text();
	const slot = (async () => {
		const signal = /^BASELINE_KEPT (.+)$/m;
		let stdout = "";
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout) {
			stdout += decoder.decode(chunk, { stream: true });
			const kept = signal.exec(stdout)?.[1];
			if (kept !== undefined) return kept;
		}
		throw new Error(`UNKNOWN: the child never kept a baseline for ${id}\n${stdout}\n${(await stderr).slice(-4_000)}`);
	})();
	// A row that fails before it reads `slot` must not also see an unhandled rejection.
	slot.catch(() => undefined);
	return {
		slot,
		kill: async () => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await child.exited;
		},
	};
}

// If this regresses, a process that dies while an isolated run is open leaves the parent checkout's uncommitted
// change on disk where nothing removes it, or `omp worktree clear` removes a live run's baseline under it.
it.skipIf(CHILD_ROOT !== undefined)(
	"keeps a live run's baseline from `omp worktree clear`, and lets it remove a killed run's",
	async () => {
		using scratch = TempDir.createSync("@omp-isolation-baseline-kill-");
		const root = scratch.absolute();
		const { repo, tmp, worktrees } = await childFixture(root);
		const child = startChildRun(root, "BaselineKill");
		try {
			await withWorktreesDir(worktrees, async () => {
				const baseDir = await child.slot;
				// `clear` first: the baseline read after it is the one `clear` left.
				const cleared = await clearOrphans();
				const live = {
					baseDir: baseDir === taskIsolationBaseDir(repo, "BaselineKill"),
					cleared,
					baselines: await baselinesBeside(baseDir),
					// The checkout itself (`m`) holds the uncommitted change; nothing else in the slot may.
					inSlot: (await filesHoldingMarker(baseDir)).filter(file => !file.startsWith(`m${path.sep}`)),
					inTemp: await filesHoldingMarker(tmp),
				};
				await child.kill();
				const afterKill = {
					cleared: await clearOrphans(),
					baseDirLeft: await onDisk(baseDir),
					baselines: await baselinesBeside(baseDir),
					inTemp: await filesHoldingMarker(tmp),
				};
				// The row: while the run is open, its baseline is one private file in a dir beside its task-isolation
				// dir, with the run's record, nowhere else, and `omp worktree clear` leaves it; once its process is
				// killed, `clear` removes both.
				expect({ live, afterKill }).toEqual({
					live: {
						baseDir: true,
						cleared: { removed: 0, failed: 0 },
						baselines: ONE_LIVE_BASELINE,
						inSlot: [],
						inTemp: [],
					},
					afterKill: { cleared: { removed: 2, failed: 0 }, baseDirLeft: false, baselines: [], inTemp: [] },
				});
			});
		} finally {
			await child.kill();
		}
	},
	90_000,
);

// If this regresses, `omp worktree clear` keeps a killed run's baseline (the parent checkout's uncommitted change) for
// as long as an agent holds the id's task-isolation dir again, or removes that agent's baseline with it.
it.skipIf(CHILD_ROOT !== undefined).each(["similar", "same"] as const)(
	"clears an old crashed baseline beside a %s live agent",
	async which => {
		using scratch = TempDir.createSync("@omp-isolation-baseline-replaced-");
		const root = scratch.absolute();
		const { worktrees } = await childFixture(root);
		const children: ChildRun[] = [];
		try {
			await withWorktreesDir(worktrees, async () => {
				const first = startChildRun(root, "BaselineKill");
				children.push(first);
				const firstSlot = await first.slot;
				const firstLive = { cleared: await clearOrphans(), baselines: await baselinesBeside(firstSlot) };
				const [oldBaseline] = await baselinePathsBeside(firstSlot);
				await first.kill();
				const replacement = startChildRun(root, which === "same" ? "BaselineKill" : "BaselineKillOther");
				children.push(replacement);
				const slot = await replacement.slot;
				const [newBaseline] = (await baselinePathsBeside(slot)).filter(dir => dir !== oldBaseline);
				const replaced = {
					oldBaselineLeft: await onDisk(oldBaseline),
					cleared: await clearOrphans(),
					oldBaselineCleared: !(await onDisk(oldBaseline)),
					newBaselineKept: await onDisk(newBaseline),
					baselines: await baselinesBeside(slot),
				};
				await replacement.kill();
				const afterBoth = { cleared: await clearOrphans(), left: await leftBesideLeaseFiles(worktrees) };
				// The row: the first agent's baseline is kept while it lives. Once it is killed, the old baseline goes,
				// and the new agent's stays: a new agent with the same id removes the old one as it starts, beside the
				// task-isolation dir it takes over, and `clear` removes it with its old dir beside another id's. Once
				// both are killed, `clear` leaves nothing.
				expect({ sameSlot: slot === firstSlot, firstLive, replaced, afterBoth }).toEqual({
					sameSlot: which === "same",
					firstLive: { cleared: { removed: 0, failed: 0 }, baselines: ONE_LIVE_BASELINE },
					replaced: {
						oldBaselineLeft: which === "similar",
						cleared: { removed: which === "same" ? 0 : 2, failed: 0 },
						oldBaselineCleared: true,
						newBaselineKept: true,
						baselines: ONE_LIVE_BASELINE,
					},
					afterBoth: { cleared: { removed: 2, failed: 0 }, left: [] },
				});
			});
		} finally {
			for (const child of children) await child.kill();
		}
	},
	90_000,
);

// If this regresses, a new run with a killed run's agent id leaves the killed run's baseline (the parent checkout's
// uncommitted change) beside the task-isolation dir it takes over, `omp worktree clear` keeps it there for as long as
// the new run holds that dir, or a removal of it that fails fails the new run.
it.skipIf(CHILD_ROOT !== undefined).each([
	{ outcome: "succeeds", failures: 0 },
	{ outcome: "fails", failures: 1 },
])(
	"starts a new run of a killed run's id and lets the killed run's baseline go, when the new run's removal of it $outcome",
	async ({ failures }) => {
		const id = "BaselineCrash";
		using scratch = TempDir.createSync("@omp-isolation-baseline-crash-");
		const root = scratch.absolute();
		const { repo, worktrees } = await childFixture(root);
		const child = startChildRun(root, id);
		try {
			await withWorktreesDir(worktrees, async () => {
				const slot = await child.slot;
				const whileChildLives = { cleared: await clearOrphans(), baselines: await baselinesBeside(slot) };
				const [killedBaseline] = await baselinePathsBeside(slot);
				await child.kill();
				const removals = failBaselineRemovals(failures);
				interface DuringRun {
					killedBaselineLeft: boolean;
					cleared: Cleared;
					killedBaselineCleared: boolean;
					baselines: BaselineDir[];
				}
				let duringRun: DuringRun | undefined;
				vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
					const killedBaselineLeft = await onDisk(killedBaseline);
					const cleared = await clearOrphans();
					duringRun = {
						killedBaselineLeft,
						cleared,
						killedBaselineCleared: !(await onDisk(killedBaseline)),
						baselines: await baselinesBeside(slot),
					};
					return result(options.id);
				});
				const settled = await runIsolatedSubprocess({
					baseOptions: baseOptions(id, false),
					context: { repoRoot: repo },
					openWorkspace: nativeWorkspace(natives.IsoBackendKind.Rcopy),
					agentId: id,
					mergeMode: "patch",
					artifactsDir: root,
					buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
				});
				// The row: the new run starts either way. It removes the killed run's baseline as it starts; when that
				// removal fails, `clear` removes it while the new run holds the task-isolation dir. The new run's own
				// baseline stays while it runs, and nothing is left after it.
				expect({
					whileChildLives,
					error: settled.error,
					injected: removals.injected,
					duringRun,
					afterRun: await baselinesBeside(slot),
					cleared: await clearOrphans(),
					left: await leftBesideLeaseFiles(worktrees),
				}).toEqual({
					whileChildLives: { cleared: { removed: 0, failed: 0 }, baselines: ONE_LIVE_BASELINE },
					error: undefined,
					injected: failures,
					duringRun: {
						killedBaselineLeft: failures > 0,
						cleared: { removed: failures > 0 ? 1 : 0, failed: 0 },
						killedBaselineCleared: true,
						baselines: ONE_LIVE_BASELINE,
					},
					afterRun: [],
					cleared: { removed: 0, failed: 0 },
					left: [],
				});
			});
		} finally {
			await child.kill();
		}
	},
	90_000,
);

// The kill rows' child process: it keeps agent `CHILD_ID`'s run open, its baseline taken, until the parent kills it.
it.skipIf(CHILD_ROOT === undefined)(
	CHILD_ROW,
	async () => {
		const root = CHILD_ROOT!;
		const { repo, tmp, worktrees } = childPaths(root);
		process.env.OMP_WORKTREE_DIR = worktrees;
		process.env.TMPDIR = tmp;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(() => {
			process.stdout.write(`BASELINE_KEPT ${taskIsolationBaseDir(repo, CHILD_ID)}\n`);
			return Promise.withResolvers<SingleResult>().promise;
		});
		const settled = await runIsolatedSubprocess({
			baseOptions: baseOptions(CHILD_ID, false),
			context: { repoRoot: repo },
			openWorkspace: nativeWorkspace(natives.IsoBackendKind.Rcopy),
			agentId: CHILD_ID,
			mergeMode: "patch",
			artifactsDir: path.join(root, "artifacts"),
			buildFailureResult: error => ({ ...result(CHILD_ID), exitCode: 1, error: String(error) }),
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
			duringRun: { beside: ONE_LIVE_BASELINE, inSlot: [] },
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
			whileParked: { status: "parked", adopted: true, baselines: { beside: ONE_LIVE_BASELINE, inSlot: [] } },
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
			duringRun: { beside: ONE_LIVE_BASELINE, inSlot: [] },
			hookCalls: 1,
			afterRelease: { beside: [], inSlot: [] },
		});
	});
});

describe.skipIf(CHILD_ROOT !== undefined)("an isolated run's baseline as the run starts", () => {
	// If this regresses, `omp worktree clear` run while a run makes its baseline dir finds that dir without the run's
	// record, removes it as a leftover, and the run fails to start.
	it("keeps the baseline dir a starting run makes from `omp worktree clear`, and the run starts", async () => {
		const id = "BaselineStarting";
		using scratch = TempDir.createSync("@omp-isolation-baseline-starting-");
		const { repo, worktrees, baseDir } = await fixture(scratch);
		// `clear` runs just before the run writes its baseline's record, and just before it names the dir a baseline dir.
		const clears: { before: string; cleared: Cleared }[] = [];
		const realWriteFile = fs.writeFile.bind(fs);
		vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
			if (typeof file === "string" && path.basename(file) === BASELINE_OWNER_FILE) {
				clears.push({ before: "the record", cleared: await clearOrphans() });
			}
			return realWriteFile(file, data, options);
		});
		const realRename = fs.rename.bind(fs);
		vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (typeof to === "string" && path.basename(to).startsWith(`${path.basename(baseDir)}.baseline-`)) {
				clears.push({ before: "the name", cleared: await clearOrphans() });
			}
			return realRename(from, to);
		});
		let duringRun: { slot: string[]; cleared: Cleared; baselines: BaselineDir[] } | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const cleared = await clearOrphans();
			duringRun = { slot: await fs.readdir(baseDir), cleared, baselines: await baselinesBeside(baseDir) };
			return result(options.id);
		});
		const settled = await withWorktreesDir(worktrees, () =>
			runIsolatedSubprocess({
				baseOptions: baseOptions(id, false),
				context: { repoRoot: repo },
				openWorkspace: checkoutWorkspace(repo, baseDir, {}),
				agentId: id,
				mergeMode: "patch",
				artifactsDir: scratch.path(),
				buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
			}),
		);
		// The row: `clear` at either step of making the baseline dir removes nothing, the run starts, its baseline is
		// beside the task-isolation dir with its record and nothing of it is left inside that dir, `clear` during the run
		// keeps it, and the run's end removes it.
		expect({ error: settled.error, clears, duringRun, afterRun: await baselinesBeside(baseDir) }).toEqual({
			error: undefined,
			clears: [
				{ before: "the record", cleared: { removed: 0, failed: 0 } },
				{ before: "the name", cleared: { removed: 0, failed: 0 } },
			],
			duringRun: { slot: [ISOLATION_OWNER_FILE], cleared: { removed: 0, failed: 0 }, baselines: ONE_LIVE_BASELINE },
			afterRun: [],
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
		// The row: the workspace is retained all the same, and its move carries no baseline; the run's end withdrew its
		// record, tried three times, warned with the baseline's path and left it beside the moved dir; a parked agent's
		// release removes it, and otherwise `omp worktree clear` does, since the run is done with it.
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
				baselines: ONE_WITHDRAWN_BASELINE,
			},
			afterRelease: keepAlive ? [] : ONE_WITHDRAWN_BASELINE,
			cleared: { removed: keepAlive ? 0 : 1, failed: 0 },
			afterClear: [],
			retainedSlotKept: true,
		});
	});

	// If this regresses, a run that could neither withdraw its record nor remove its baseline leaves the parent
	// checkout's uncommitted change on disk for as long as its process lives, though that process launched the id
	// again, or a later launch removes the baseline of the launch that holds the id now.
	it("removes the baseline an earlier launch of the id left, as the next launch in the same process starts", async () => {
		const id = "BaselineRelaunched";
		using scratch = TempDir.createSync("@omp-isolation-baseline-relaunched-");
		const { repo, worktrees, baseDir } = await fixture(scratch);
		const subprocess = vi
			.spyOn(executorModule, "runSubprocess")
			.mockImplementation(async options => result(options.id));
		const removals = failBaselineRemovals(3, 1);
		const warned = baselineWarnings();
		const launch = () =>
			runIsolatedSubprocess({
				baseOptions: baseOptions(id, false),
				context: { repoRoot: repo },
				openWorkspace: checkoutWorkspace(repo, baseDir, {}),
				agentId: id,
				mergeMode: "patch",
				artifactsDir: scratch.path(),
				buildFailureResult: error => ({ ...result(id), exitCode: 1, error: String(error) }),
			});
		const first = await launch();
		const [firstBaseline] = await baselinePathsBeside(baseDir);
		const afterFirst = {
			error: first.error,
			injected: { ...removals },
			warned: warned(),
			cleared: await withWorktreesDir(worktrees, clearOrphans),
			baselines: await baselinesBeside(baseDir),
		};
		let duringSecond: { firstBaselineLeft: boolean; cleared: Cleared; baselines: BaselineDir[] } | undefined;
		subprocess.mockImplementation(async options => {
			const firstBaselineLeft = await onDisk(firstBaseline);
			duringSecond = {
				firstBaselineLeft,
				cleared: await withWorktreesDir(worktrees, clearOrphans),
				baselines: await baselinesBeside(baseDir),
			};
			return result(options.id);
		});
		const second = await launch();
		// The row: the first launch's end failed to withdraw its record and to remove its baseline, so `omp worktree
		// clear` keeps that baseline while the launch's record and the task-isolation dir's marker name it. The second
		// launch of the id removes it as it starts, `clear` during that launch keeps the second launch's baseline, and
		// nothing is left after it.
		expect({
			afterFirst,
			secondError: second.error,
			duringSecond,
			afterSecond: await baselinesBeside(baseDir),
		}).toEqual({
			afterFirst: {
				error: undefined,
				injected: { injected: 3, records: 1 },
				warned: [firstBaseline],
				cleared: { removed: 0, failed: 0 },
				baselines: ONE_LIVE_BASELINE,
			},
			secondError: undefined,
			duringSecond: { firstBaselineLeft: false, cleared: { removed: 0, failed: 0 }, baselines: ONE_LIVE_BASELINE },
			afterSecond: [],
		});
	});
});

describe.skipIf(CHILD_ROOT !== undefined)("a dir named as a baseline dir", () => {
	// If this regresses, `omp worktree clear` without `--all` deletes a live sandbox, with the work in it, nested in a
	// legacy project dir whose name reads as a baseline dir's (`<task-isolation dir>.baseline-XXXXXX`).
	it.each(["perf.baseline-2024", "perf-baseline-2024"])(
		"keeps a live sandbox nested in the legacy project dir %s",
		async project => {
			using scratch = TempDir.createSync("@omp-isolation-baseline-legacy-");
			const worktrees = scratch.join("wt");
			const sandbox = path.join(worktrees, project, "LiveAgent");
			await fs.mkdir(path.join(sandbox, "m"), { recursive: true });
			await Bun.write(path.join(sandbox, "m", "work.txt"), "work in progress\n");
			await writeIsolationOwner(sandbox, "LiveAgent");
			const cleared = await withWorktreesDir(worktrees, clearOrphans);
			// The row: a dir that holds more than a baseline's own files is no baseline dir, whatever its name, so
			// `clear` looks inside it, finds the live sandbox there, and keeps it with its work.
			expect({ cleared, workKept: await Bun.file(path.join(sandbox, "m", "work.txt")).exists() }).toEqual({
				cleared: { removed: 0, failed: 0 },
				workKept: true,
			});
		},
	);
});
