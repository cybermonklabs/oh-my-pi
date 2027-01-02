import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { type IsolationWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { drive, flush } from "../helpers/fake-clock";
import { taskResult } from "../helpers/Ucodingagen10";
import { executorOptions, fakeSession, mockCreateAgentSession, yieldingSession } from "../helpers/ucodingagen9";

const OWNER = "SameIdOwner";
/** Well past 60,000 ms: a reservation bounded by a clock instead of its launch's cleanup is gone by then. */
const PAST_EXPIRY_MS = 120_000;
/** Teardown steps added as a test acquires what they release; run newest first, each even if one before threw. */
const cleanups: Array<() => unknown> = [];
let scratch: string;
let artifactsDir: string;

beforeEach(async () => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-launch-reservation-"));
	artifactsDir = path.join(scratch, "artifacts");
	await fs.mkdir(artifactsDir);
});

afterEach(async () => {
	vi.useRealTimers();
	const errors: unknown[] = [];
	for (const step of cleanups.splice(0).reverse()) {
		try {
			await step();
		} catch (error) {
			errors.push(error);
		}
	}
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	await fs.rm(scratch, { recursive: true, force: true });
	if (errors.length > 0) throw errors[0];
});

/** A live agent holding `OWNER`, with its output file written. */
async function liveOwner() {
	const outputPath = path.join(artifactsDir, `${OWNER}.md`);
	await Bun.write(outputPath, "The owner's report.\n");
	const ref = AgentRegistry.global().register({
		id: OWNER,
		displayName: "task",
		kind: "sub",
		session: fakeSession().session,
		sessionFile: path.join(artifactsDir, `${OWNER}.jsonl`),
		status: "running",
		history: { outputPath },
	});
	return { ref, outputPath };
}

/**
 * Records every new reservation `registry` grants from now on, and returns a reader of the token of the first one
 * granted for an id: a launch keeps its token to itself.
 */
function recordReservations(registry: AgentRegistryApi): (id: string) => string | undefined {
	const reserveLaunch = registry.reserveLaunch.bind(registry);
	const granted: Array<{ id: string; token: string }> = [];
	vi.spyOn(registry, "reserveLaunch").mockImplementation((id, token) => {
		const reserved = reserveLaunch(id, token);
		if (token === undefined && reserved !== undefined) granted.push({ id, token: reserved });
		return reserved;
	});
	return id => granted.find(grant => grant.id === id)?.token;
}

/** Whether `token` still holds the launch reservation of `id` in `registry`. */
function holdsReservation(registry: AgentRegistryApi, id: string, token: string | undefined): boolean {
	return token !== undefined && registry.reserveLaunch(id, token) === token;
}

/** Whether a launch of `id` ended with `error` because another launch or agent held the id. */
function refusedFor(id: string, error: string | undefined): boolean | undefined {
	return error?.includes(`Agent "${id}" is already owned by another session generation.`);
}

/** Every path under `dir`, sorted. */
async function treeEntries(dir: string): Promise<string[]> {
	return (await fs.readdir(dir, { recursive: true })).sort();
}

describe("launch reservations", () => {
	it("admit one launch per id, never over a live agent, and release only to their token", () => {
		const registry = AgentRegistry.global();
		const token = registry.reserveLaunch("Free")!;
		expect(token).toBeString();
		expect(registry.reserveLaunch("Free")).toBeUndefined();
		expect(registry.reserveLaunch("Free", token)).toBe(token);
		expect(registry.reserveLaunch("Free", "other")).toBeUndefined();
		registry.releaseLaunch("Free", "other");
		expect(registry.reserveLaunch("Free")).toBeUndefined();
		registry.releaseLaunch("Free", token);
		expect(registry.reserveLaunch("Free")).toBeString();

		registry.register({
			id: "Live",
			displayName: "task",
			kind: "sub",
			session: fakeSession().session,
			status: "running",
		});
		expect(registry.reserveLaunch("Live")).toBeUndefined();
		// A parked agent with no session may be a dead corpse: the launch's reclaim check decides.
		registry.register({ id: "Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
		expect(registry.reserveLaunch("Parked")).toBeString();
	});

	for (const settle of ["resolve", "reject"] as const) {
		it(`holds a launch's id past ${PAST_EXPIRY_MS} ms until its deferred session disposal settles, and releases it once that disposal ${settle}s`, async () => {
			// If this regresses, the id is let go while the first launch's session disposal still runs under it, at a
			// clock's expiry or at the run's end, and a same-id launch opens and writes beside that disposal; or a
			// disposal that fails keeps the id from every later launch.
			const id = settle === "resolve" ? "DisposalResolves" : "DisposalRejects";
			const registry = AgentRegistry.global();
			const tokenOf = recordReservations(registry);
			// The first launch's session disposal waits for the test, past the run's cleanup grace.
			const disposalGate = Promise.withResolvers<void>();
			const first = yieldingSession();
			const dispose = first.session.dispose.bind(first.session);
			vi.spyOn(first.session, "dispose").mockImplementation(async options => {
				await disposalGate.promise;
				await dispose(options);
				if (settle === "reject") throw new Error("The first launch's session disposal failed.");
			});
			const created = mockCreateAgentSession(first.session);
			let deferred: Promise<void> | undefined;
			cleanups.push(async () => {
				disposalGate.resolve();
				await deferred;
			});

			vi.useFakeTimers();
			const launched = await drive(
				runSubprocess(
					executorOptions({
						id,
						artifactsDir,
						keepAlive: false,
						cleanupGraceMs: 0,
						onCleanupDeferred: completion => {
							deferred = completion;
						},
					}),
				),
			);
			const disposal = deferred;
			if (!disposal) throw new Error("The first launch's session disposal ended within its cleanup grace.");
			vi.advanceTimersByTime(PAST_EXPIRY_MS);
			const heldPastExpiry = holdsReservation(registry, id, tokenOf(id));
			vi.useRealTimers();
			const before = await treeEntries(artifactsDir);
			const fromThisThread = await runSubprocess(executorOptions({ id, artifactsDir, keepAlive: false }));
			const afterRefusals = { artifacts: await treeEntries(artifactsDir), sessions: created.mock.calls.length };
			disposalGate.resolve();
			await disposal;

			const again = registry.reserveLaunch(id);
			if (again !== undefined) registry.releaseLaunch(id, again);
			expect({
				first: { exitCode: launched.exitCode, error: launched.error },
				heldPastExpiry,
				fromThisThread: { exitCode: fromThisThread.exitCode, refused: refusedFor(id, fromThisThread.error) },
				...afterRefusals,
				heldAfterDisposal: holdsReservation(registry, id, tokenOf(id)),
				reservable: again !== undefined,
			}).toEqual({
				first: { exitCode: 0, error: undefined },
				heldPastExpiry: true,
				fromThisThread: { exitCode: 1, refused: true },
				artifacts: before,
				sessions: 1,
				heldAfterDisposal: false,
				reservable: true,
			});
		}, 120_000);
	}

	/** Which of a failed isolated launch's two cleanups is let go first, and how both settle. */
	const ISOLATED_CLEANUP_ORDERS = [
		{ id: "RunCleanupFirst", first: "run", settle: "resolve" },
		{ id: "WorkspaceCleanupFirst", first: "workspace", settle: "reject" },
	] as const;

	for (const row of ISOLATED_CLEANUP_ORDERS) {
		it(`holds an isolated launch's id past ${PAST_EXPIRY_MS} ms until both its run's and its workspace's cleanups ${row.settle}, the ${row.first}'s first`, async () => {
			// If this regresses, the id is let go at a clock's expiry, or once one of the two cleanups settled while the
			// other still runs under it, and a same-id launch opens its workspace where that cleanup still deletes; or a
			// cleanup that fails keeps the id from every later launch.
			const id = row.id;
			const registry = AgentRegistry.global();
			const tokenOf = recordReservations(registry);
			const repoRoot = path.join(scratch, "repo");
			await fs.mkdir(repoRoot);
			// The run fails, so the runner returns without waiting for the run's cleanup (its session disposal), which
			// waits for the test past the run's cleanup grace.
			const runGate = Promise.withResolvers<void>();
			const failing = fakeSession({
				onPrompt: () => {
					throw new Error("The isolated run failed.");
				},
			});
			const dispose = failing.session.dispose.bind(failing.session);
			vi.spyOn(failing.session, "dispose").mockImplementation(async options => {
				await runGate.promise;
				await dispose(options);
				if (row.settle === "reject") throw new Error("The run's session disposal failed.");
			});
			mockCreateAgentSession(failing.session);
			// The workspace cleanup, which starts once the run's cleanup has settled, waits for the test too.
			const workspaceGate = Promise.withResolvers<void>();
			const workspaceCleanupStarted = Promise.withResolvers<void>();
			const opened: string[] = [];
			const openWorkspace = async (_repoRoot: string, agentId: string): Promise<IsolationWorkspace> => {
				opened.push(agentId);
				const dir = path.join(scratch, "workspace");
				await fs.mkdir(dir, { recursive: true });
				return {
					dir,
					// A failed run captures nothing, so the workspace's own start needs no baseline.
					start: {
						rootPatch: async () => "",
						baseline: () => Promise.reject(new Error("A failed run reads no baseline.")),
					},
					retain: async () => ({ dir, sidecarOk: true }),
					cleanup: async () => {
						workspaceCleanupStarted.resolve();
						await workspaceGate.promise;
						if (row.settle === "reject") throw new Error("The workspace cleanup failed.");
					},
				};
			};
			cleanups.push(async () => {
				runGate.resolve();
				workspaceGate.resolve();
				await flush();
			});
			const launch = () =>
				runIsolatedSubprocess({
					baseOptions: executorOptions({ id, cwd: repoRoot, artifactsDir, keepAlive: false, cleanupGraceMs: 0 }),
					context: { repoRoot },
					openWorkspace,
					agentId: id,
					mergeMode: "patch",
					artifactsDir,
					buildFailureResult: error => ({
						...taskResult(id, "task", { output: "", durationMs: 0, requests: 0 }),
						exitCode: 1,
						error: String(error),
					}),
				});

			vi.useFakeTimers();
			const failed = await drive(launch());
			vi.advanceTimersByTime(PAST_EXPIRY_MS);
			const heldPastExpiry = holdsReservation(registry, id, tokenOf(id));
			vi.useRealTimers();
			const before = await treeEntries(artifactsDir);
			const fromThisThread = await launch();
			const artifacts = await treeEntries(artifactsDir);
			const gates = { run: runGate, workspace: workspaceGate };
			gates[row.first].resolve();
			// The workspace cleanup starts only once the run's cleanup has settled: after the run's gate, wait for that
			// start; after the workspace's gate, nothing can start until the run's gate opens.
			if (row.first === "run") await workspaceCleanupStarted.promise;
			else await flush();
			const heldAfterFirst = holdsReservation(registry, id, tokenOf(id));
			gates[row.first === "run" ? "workspace" : "run"].resolve();
			await workspaceCleanupStarted.promise;
			await flush();

			const again = registry.reserveLaunch(id);
			if (again !== undefined) registry.releaseLaunch(id, again);
			expect({
				failed: failed.exitCode,
				heldPastExpiry,
				fromThisThread: { exitCode: fromThisThread.exitCode, refused: refusedFor(id, fromThisThread.error) },
				opened,
				artifacts,
				heldAfterFirst,
				heldAfterBoth: holdsReservation(registry, id, tokenOf(id)),
				reservable: again !== undefined,
			}).toEqual({
				failed: 1,
				heldPastExpiry: true,
				fromThisThread: { exitCode: 1, refused: true },
				opened: [id],
				artifacts: before,
				heldAfterFirst: true,
				heldAfterBoth: false,
				reservable: true,
			});
		}, 120_000);
	}
});

describe("a launch refused for an id a live agent holds", () => {
	it("creates no session and leaves the owner's output and record as they were", async () => {
		const { ref, outputPath } = await liveOwner();
		const create = mockCreateAgentSession(fakeSession().session);
		const result = await runSubprocess(executorOptions({ id: OWNER, artifactsDir }));
		expect(result.exitCode).not.toBe(0);
		expect(result.error).toContain("already owned");
		expect(create).not.toHaveBeenCalled();
		expect(await Bun.file(outputPath).text()).toBe("The owner's report.\n");
		expect(await Bun.file(path.join(artifactsDir, `${OWNER}.json`)).exists()).toBe(false);
		expect(AgentRegistry.global().get(OWNER)).toBe(ref);
		expect(ref.history?.outputPath).toBe(outputPath);
	});

	it("opens no isolated workspace in the owner's slot", async () => {
		await liveOwner();
		const openWorkspace = vi.fn();
		const result = await runIsolatedSubprocess({
			baseOptions: executorOptions({ id: OWNER, cwd: "/repo", artifactsDir }),
			context: { repoRoot: "/repo" },
			openWorkspace,
			agentId: OWNER,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({
				...taskResult(OWNER, "task", { output: "", durationMs: 0, requests: 0 }),
				exitCode: 1,
				error: String(error),
			}),
		});
		expect(result.error).toContain("already owned");
		expect(openWorkspace).not.toHaveBeenCalled();
	});
});

describe("an isolated launch whose workspace open is stopped", () => {
	const id = "OpenWaitCancelled";
	/**
	 * Runs an isolated launch whose workspace open waits, as a start waits for another start's repository lock, until
	 * the run's signal stops it (`stop`: the caller cancels), or fails on its own (`fail`: no cancel).
	 */
	async function launchWithOpenWait(end: "stop" | "fail") {
		const controller = new AbortController();
		const waiting = Promise.withResolvers<void>();
		const openFailure = new Error("The workspace could not be opened.");
		const openWorkspace = (
			_repoRoot: string,
			_agentId: string,
			signal?: AbortSignal,
		): Promise<IsolationWorkspace> => {
			const { promise, reject } = Promise.withResolvers<IsolationWorkspace>();
			signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			if (end === "fail") reject(openFailure);
			waiting.resolve();
			return promise;
		};
		const pending = runIsolatedSubprocess({
			baseOptions: executorOptions({ id, cwd: "/repo", artifactsDir, signal: controller.signal }),
			context: { repoRoot: "/repo" },
			openWorkspace,
			agentId: id,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({
				...taskResult(id, "task", { output: "", durationMs: 0, requests: 0 }),
				exitCode: 1,
				error: String(error),
			}),
		});
		await waiting.promise;
		if (end === "stop") controller.abort(new Error("The caller stopped the task."));
		return pending;
	}

	it("ends as cancelled before start when the run's signal stops the wait, as a run cancelled at its start does", async () => {
		const result = await launchWithOpenWait("stop");

		expect(result).toMatchObject({
			exitCode: 1,
			aborted: true,
			abortReason: "Cancelled before start",
			error: "Cancelled before start",
		});
	});

	it("control: an open that fails with no cancel is the run's failure", async () => {
		const result = await launchWithOpenWait("fail");

		expect(result.exitCode).toBe(1);
		expect(result.aborted).toBeUndefined();
		expect(result.error).toContain("The workspace could not be opened.");
	});
});
