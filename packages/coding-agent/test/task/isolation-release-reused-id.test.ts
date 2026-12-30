/**
 * The registry can remove a kept-alive isolated agent without a release (its session's own dispose unregisters it),
 * and its adoption's release hook then captures the work done in its worktree since the run ended and deletes the
 * worktree. A fresh spawn of the same id opens its worktree at the same path (the native workspace is keyed by
 * repository and agent id), so it waits until that hook has ended, and a cancel ends that wait without opening it.
 * Real git repository, native workspace, capture and deletion; the executor is stubbed.
 */
import { $, file, write } from "bun";
import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import { nativeWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as worktree from "@oh-my-pi/pi-coding-agent/task/worktree";
import { IsoBackendKind } from "@oh-my-pi/pi-natives";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";

const ID = "ReusedAfterRemoval";
const roots: string[] = [];
const savedWorktreeDir = process.env.OMP_WORKTREE_DIR;

afterEach(async () => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	if (savedWorktreeDir === undefined) delete process.env.OMP_WORKTREE_DIR;
	else process.env.OMP_WORKTREE_DIR = savedWorktreeDir;
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

/**
 * A first isolated run of {@link ID} that ends kept alive, work written in its worktree after the run, and the
 * registry's removal of the agent without a release: returned with the removed generation's release hook held at its
 * capture, until `allowReleaseCapture` resolves.
 */
async function removedWithReleaseHeld() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reused-id-"));
	roots.push(root);
	process.env.OMP_WORKTREE_DIR = path.join(root, "sandboxes");
	const repo = path.join(root, "repo");
	await fs.mkdir(repo);
	await $`git init --initial-branch=main`.cwd(repo).quiet();
	await write(path.join(repo, "payload.txt"), "base\n");
	await $`git add payload.txt`.cwd(repo).quiet();
	await $`git -c user.name=Test -c user.email=test@example.test commit -m base`.cwd(repo).quiet();
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(artifactsDir);
	const patchPath = path.join(artifactsDir, `${ID}.patch`);
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const result: SingleResult = {
		index: 0,
		id: ID,
		agent: "task",
		agentSource: "bundled",
		task: "probe",
		assignment: "probe",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 0,
		tokens: 0,
		requests: 0,
	};
	const open = nativeWorkspace(IsoBackendKind.Rcopy);
	const firstCleanup = Promise.withResolvers<void>();
	const state = { opened: 0, starts: 0, releasedContent: null as string | null };
	const dirs: string[] = [];
	const run = (signal?: AbortSignal) =>
		runIsolatedSubprocess({
			baseOptions: {
				cwd: repo,
				agent: { name: "task", description: "probe", source: "bundled", systemPrompt: "probe" },
				task: "probe",
				index: 0,
				id: ID,
				keepAlive: true,
				signal,
			},
			context: { repoRoot: repo },
			openWorkspace: async (repoRoot, agentId) => {
				const generation = ++state.opened;
				const workspace = await open(repoRoot, agentId);
				dirs[generation] = workspace.dir;
				return {
					...workspace,
					cleanup: async () => {
						try {
							await workspace.cleanup();
						} finally {
							if (generation === 1) firstCleanup.resolve();
						}
					},
				};
			},
			agentId: ID,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({ ...result, exitCode: 1, error: String(error) }),
		});

	const releaseCapturing = Promise.withResolvers<void>();
	const allowReleaseCapture = Promise.withResolvers<void>();
	const replacementRunning = Promise.withResolvers<void>();
	const finishReplacement = Promise.withResolvers<void>();
	let oldReleaseStarted = false;
	const capture = worktree.captureDeltaPatch;
	vi.spyOn(worktree, "captureDeltaPatch").mockImplementation(async (...args) => {
		if (oldReleaseStarted && state.releasedContent === null) {
			releaseCapturing.resolve();
			await allowReleaseCapture.promise;
			state.releasedContent = await file(path.join(String(args[0]), "payload.txt")).text();
		}
		return capture(...args);
	});
	vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
		const generation = ++state.starts;
		await write(path.join(options.worktree!, "payload.txt"), generation === 1 ? "first result\n" : "replacement\n");
		const session = {
			dispose: async () => {},
			sessionManager: { getUsageStatistics: () => ({ cost: 0, subagentCost: 0 }) },
		} as unknown as AgentSession;
		const ref = registry.register({
			id: ID,
			kind: "sub",
			displayName: ID,
			session,
			sessionFile: null,
			status: "idle",
		});
		const onRelease =
			generation === 1
				? async () => {
						oldReleaseStarted = true;
						await options.onRelease?.();
					}
				: options.onRelease;
		lifecycle.adopt(ID, { idleTtlMs: 0, onRelease }, ref);
		if (generation === 2) {
			replacementRunning.resolve();
			await finishReplacement.promise;
		}
		return result;
	});

	const first = await run();
	expect(first.error).toBeUndefined();
	expect(await file(patchPath).text()).toContain("+first result");
	// Work done in the kept worktree after the run, then the registry removes the agent without a release.
	await write(path.join(dirs[1]!, "payload.txt"), "old follow-up\n");
	expect(registry.unregister(ID)).toBe(true);
	await releaseCapturing.promise;
	return {
		lifecycle,
		registry,
		run,
		dirs,
		state,
		firstCleanup,
		allowReleaseCapture,
		replacementRunning,
		finishReplacement,
	};
}

/** Let a spawn that does not wait get past the wait: it holds the id's launch reservation meanwhile. */
async function giveTheSpawnTime(): Promise<void> {
	for (let turn = 0; turn < 20; turn++) await new Promise<void>(resolve => setTimeout(resolve, 5));
}

it("starts a fresh spawn of a removed agent's id only once its release hook has captured and deleted the old worktree", async () => {
	// If this regresses, the new generation opens its worktree where the old generation's hook still captures and then
	// deletes: the hook captures the new generation's work as the old one's, and deletes the new worktree under it.
	const held = await removedWithReleaseHeld();
	const releasingDuringHook = held.lifecycle.isReleasing(ID);

	const second = held.run();
	await giveTheSpawnTime();
	const enteredWhileReleasing = held.state.starts === 2;
	held.allowReleaseCapture.resolve();
	await held.firstCleanup.promise;
	await held.replacementRunning.promise;
	const replacementPayload = await file(path.join(held.dirs[2]!, "payload.txt"))
		.text()
		.catch((error: NodeJS.ErrnoException) => `unreadable: ${error.code}`);
	held.finishReplacement.resolve();
	const replaced = await second;

	expect({
		releasingDuringHook,
		enteredWhileReleasing,
		releasedContent: held.state.releasedContent,
		replacementPayload,
		error: replaced.error,
	}).toEqual({
		releasingDuringHook: true,
		enteredWhileReleasing: false,
		releasedContent: "old follow-up\n",
		replacementPayload: "replacement\n",
		error: undefined,
	});
	expect(held.lifecycle.isReleasing(ID)).toBe(false);
});

it("ends a cancelled spawn that waits for the removed agent's release without opening its workspace", async () => {
	// If this regresses, the cancelled spawn either holds the id until the old release ends, or opens its workspace
	// where that release still captures and deletes.
	const held = await removedWithReleaseHeld();
	const controller = new AbortController();
	const second = held.run(controller.signal);
	await giveTheSpawnTime();
	controller.abort("cancelled by the caller");
	const outcome = await Promise.race([
		second.then(result => ({ aborted: result.aborted, abortReason: result.abortReason })),
		Bun.sleep(1500).then(() => "still pending"),
	]);
	const token = held.registry.reserveLaunch(ID);
	const reservationHeld = token === undefined;
	if (token !== undefined) held.registry.releaseLaunch(ID, token);
	const openedBeforeRelease = held.state.opened;
	held.allowReleaseCapture.resolve();
	await held.firstCleanup.promise;
	await second;

	expect({
		outcome,
		reservationHeld,
		openedBeforeRelease,
		starts: held.state.starts,
		releasedContent: held.state.releasedContent,
	}).toEqual({
		outcome: { aborted: true, abortReason: "Cancelled before start" },
		reservationHeld: false,
		openedBeforeRelease: 1,
		starts: 1,
		releasedContent: "old follow-up\n",
	});
});
