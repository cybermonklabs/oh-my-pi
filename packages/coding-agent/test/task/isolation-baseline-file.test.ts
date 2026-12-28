/**
 * Where an isolated run keeps its baseline (the parent checkout's uncommitted change), and that it goes: a private dir
 * in the workspace's task-isolation dir, beside the owner marker, that every cleanup removes, whatever the caller's
 * release hook does, and that `omp worktree clear` removes with the dir after a crash.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	nativeWorkspace,
	type OpenWorkspace,
	runIsolatedSubprocess,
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

/** A baseline dir in a task-isolation dir: its mode, and each file's mode and whether it holds {@link MARKER}. */
interface BaselineDir {
	mode: number;
	files: { mode: number; holdsMarker: boolean }[];
}

/** What `baseDir` holds of a run's baseline. */
async function baselinesIn(baseDir: string): Promise<BaselineDir[]> {
	const names = (await fs.readdir(baseDir).catch(() => [])).filter(name => name.startsWith(".omp-baseline-"));
	return Promise.all(
		names.map(async name => {
			const dir = path.join(baseDir, name);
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
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) found.push(...(await filesHoldingMarker(file, root)));
		else if (entry.isFile() && (await fs.readFile(file)).includes(MARKER)) found.push(path.relative(root, file));
	}
	return found;
}

/**
 * A workspace that is the checkout `repo` itself, with task-isolation dir `baseDir`. Its cleanup removes nothing, so
 * what `baseDir` holds after a run is what the run itself left. `retained` gets what `baseDir` holds when the run
 * retains it.
 */
function checkoutWorkspace(repo: string, baseDir: string, retained: { atRetain?: BaselineDir[] }): OpenWorkspace {
	return async () => ({
		dir: repo,
		baseDir,
		retain: async () => {
			retained.atRetain = await baselinesIn(baseDir);
			return { dir: repo, sidecarOk: true };
		},
		cleanup: async () => {},
	});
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

// If this regresses, a process that dies while an isolated run is open leaves the parent checkout's uncommitted
// change on disk where nothing removes it (the OS temp dir), readable by other accounts.
it.skipIf(CHILD_ROOT !== undefined)(
	"keeps a killed run's baseline where `omp worktree clear` removes it",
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
		const previousWorktrees = process.env.OMP_WORKTREE_DIR;
		process.env.OMP_WORKTREE_DIR = worktrees;
		try {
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
			const live = {
				baseDir: baseDir === taskIsolationBaseDir(repo, "BaselineKill"),
				baselines: await baselinesIn(baseDir),
				inTemp: await filesHoldingMarker(tmp),
				cleared: await clearWorktrees({ all: false, dryRun: false, json: true }),
			};
			child.kill("SIGKILL");
			await child.exited;
			const cleared = await clearWorktrees({ all: false, dryRun: false, json: true });
			const afterKill = {
				cleared,
				baseDirLeft: await fs.stat(baseDir).then(
					() => true,
					() => false,
				),
				inTemp: await filesHoldingMarker(tmp),
			};
			// The row: while the run is open, its baseline is one private file in its task-isolation dir and nowhere in
			// the temp dir; once its process is killed, `omp worktree clear` removes it with that dir.
			expect({ live, afterKill }).toEqual({
				live: { baseDir: true, baselines: ONE_PRIVATE_BASELINE, inTemp: [], cleared: { removed: 0, failed: 0 } },
				afterKill: { cleared: { removed: 1, failed: 0 }, baseDirLeft: false, inTemp: [] },
			});
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
			await child.exited;
			if (previousWorktrees === undefined) delete process.env.OMP_WORKTREE_DIR;
			else process.env.OMP_WORKTREE_DIR = previousWorktrees;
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
	// clear` removes, and readable by other accounts while the run is open.
	it.each([
		{ name: "a one-shot run", id: "BaselineOneShot", retains: false },
		{ name: "a run whose workspace is retained", id: "BaselineRetained", retains: true },
	])("keeps the baseline of $name private, and removes it at the run's end", async ({ id, retains }) => {
		using scratch = TempDir.createSync("@omp-isolation-baseline-cleanup-");
		const repo = scratch.join("repo");
		const baseDir = scratch.join("slot");
		await dirtyCheckout(repo);
		await fs.mkdir(baseDir);
		// A file where the artifacts dir should be: the patch cannot be written, so the run retains its workspace.
		const artifactsDir = scratch.join("artifacts");
		await (retains ? Bun.write(artifactsDir, "") : fs.mkdir(artifactsDir));
		let duringRun: BaselineDir[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			duringRun = await baselinesIn(baseDir);
			return result(options.id);
		});
		const retained: { atRetain?: BaselineDir[] } = {};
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
		// list; a retained workspace's goes before the workspace moves; none is left once the run ends.
		expect({
			retainedError: settled.error?.includes("artifacts") ?? false,
			duringRun,
			atRetain: retained.atRetain,
			afterRun: await baselinesIn(baseDir),
		}).toEqual({
			retainedError: retains,
			duringRun: ONE_PRIVATE_BASELINE,
			atRetain: retains ? [] : undefined,
			afterRun: [],
		});
	});

	// If this regresses, a parked agent's release leaves its baseline on disk until `omp worktree clear` runs.
	it("keeps a parked agent's baseline until its release, and removes it then", async () => {
		const id = "BaselineParked";
		using scratch = TempDir.createSync("@omp-isolation-baseline-parked-");
		const repo = scratch.join("repo");
		const baseDir = scratch.join("slot");
		await dirtyCheckout(repo);
		await fs.mkdir(baseDir);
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
			baselines: await baselinesIn(baseDir),
		};
		await AgentLifecycleManager.global().release(id);
		expect({ error: settled.error, whileParked, afterRelease: await baselinesIn(baseDir) }).toEqual({
			error: undefined,
			whileParked: { status: "parked", adopted: true, baselines: ONE_PRIVATE_BASELINE },
			afterRelease: [],
		});
	});

	// If this regresses, a caller whose release hook fails leaves the run's baseline on disk.
	it.each([
		{ name: "a one-shot run", id: "BaselineRefusedOneShot", keepAlive: false },
		{ name: "a parked agent", id: "BaselineRefusedParked", keepAlive: true },
	])("removes the baseline of $name whose caller's release hook rejects", async ({ id, keepAlive }) => {
		using scratch = TempDir.createSync("@omp-isolation-baseline-refused-");
		const repo = scratch.join("repo");
		const baseDir = scratch.join("slot");
		await dirtyCheckout(repo);
		await fs.mkdir(baseDir);
		let hookCalls = 0;
		const onRelease = async () => {
			hookCalls++;
			throw new Error("the caller's release hook failed");
		};
		let duringRun: BaselineDir[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			duringRun = await baselinesIn(baseDir);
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
		expect({ duringRun, hookCalls, afterRelease: await baselinesIn(baseDir) }).toEqual({
			duringRun: ONE_PRIVATE_BASELINE,
			hookCalls: 1,
			afterRelease: [],
		});
	});
});
