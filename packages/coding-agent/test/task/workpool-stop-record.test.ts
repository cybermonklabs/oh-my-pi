/**
 * A work pool stopped after its session went on in another file. The file left, or the sibling the session moved to,
 * holds each worker's transcript as it was copied mid-run, so `omp --restore` of it would go on with a worker the user
 * stopped, unless the stop names the workers there.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SingleResult } from "../../src/task/task-details";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { runEvalWorkpool } from "../../src/eval/workpool-bridge";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { recordSessionActivation } from "../../src/session/exit-diagnostics";
import { SessionManager, type SessionPersistenceNotice } from "../../src/session/session-manager";
import * as discovery from "../../src/task/discovery";
import * as executor from "../../src/task/executor";
import { restoreSession } from "../../src/task/restore";
import * as structured from "../../src/task/structured-subagent";
import type { AgentDefinition } from "../../src/task/types";
import { WorkPoolRegistry } from "../../src/task/workpool";
import type { ToolSession } from "../../src/tools";

const SCOUT: AgentDefinition = {
	name: "scout",
	description: "Test scout",
	systemPrompt: "Inspect things.",
	source: "bundled",
};

const managers = new Set<AsyncJobManager>();

function makeSession(settings: Record<string, unknown> = {}): ToolSession {
	const manager = new AsyncJobManager({ retentionMs: 0 });
	managers.add(manager);
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({
			"task.maxConcurrency": 2,
			"task.maxRecursionDepth": 2,
			"task.isolation.enabled": false,
			"task.enableLsp": false,
			...settings,
		}),
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
	};
}

afterEach(async () => {
	for (const manager of managers) await manager.dispose();
	managers.clear();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	WorkPoolRegistry.resetForTests();
});

describe("a pool stopped after its session moved to a sibling", () => {
	async function runningPoolIn(live: SessionManager, name: string) {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const started = Promise.withResolvers<AbortSignal>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			started.resolve(request.signal!);
			await new Promise<void>((_resolve, reject) => {
				request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			throw new Error("unreachable");
		});
		const session: ToolSession = {
			...makeSession(),
			sessionManager: live,
			getSessionFile: () => live.getSessionFile() ?? null,
		} as unknown as ToolSession;
		await runEvalWorkpool({ op: "create", name, agent: "scout" }, { session });
		await runEvalWorkpool({ op: "push", name, items: ["one"] }, { session });
		const signal = await started.promise;
		const worker = WorkPoolRegistry.global().get("Main", name)!.agents[0]!.id;
		return { worker, session, signal };
	}

	async function stopPool(session: ToolSession, name: string): Promise<void> {
		session.asyncJobManager!.cancel(name, { ownerId: "Main" });
		await session.asyncJobManager!.getJob(name)?.promise.catch(() => {});
	}

	/**
	 * Pool worker `id`'s transcript under the parent session `parentFile`, as it reads mid-run: its turn cut off inside a
	 * call. A copy of the parent's artifacts made while the worker runs (a fork, a move to a sibling) holds it so.
	 */
	async function writeRunningWorker(parentFile: string, cwd: string, id: string): Promise<void> {
		const file = path.join(parentFile.slice(0, -".jsonl".length), `${id}.jsonl`);
		const worker = await SessionManager.open(file, undefined, undefined, {
			initialCwd: cwd,
			parentSession: parentFile,
			suppressBreadcrumb: true,
		});
		worker.appendSessionInit({ systemPrompt: ["sub prompt"], task: `${id} task`, tools: ["read", "yield"] });
		worker.appendMessage({ role: "user", content: "work", timestamp: Date.now() });
		worker.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		await worker.close();
	}

	/** Put another session's journal at `file`, as another omp moving its own session onto the path does. */
	async function putAnotherSessionAt(file: string, dir: TempDir): Promise<void> {
		const other = SessionManager.create(dir.path(), dir.join("another"));
		await other.ensureOnDisk();
		other.appendMessage({ role: "user", content: "the other session's turn", timestamp: Date.now() });
		await other.flush();
		const otherFile = other.getSessionFile()!;
		await other.close();
		fs.renameSync(otherFile, file);
	}

	/** The subagents a later `omp --restore` of the session at `file` relaunches, in a new process. */
	async function relaunchedByRestoreOf(file: string): Promise<string[]> {
		AgentRegistry.resetGlobalForTests();
		const resumed = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
		// The next CLI process records its activation before restore reads the transcript.
		recordSessionActivation(resumed);
		const entries = resumed.getEntries();
		const leafId = resumed.getLeafId();
		const jobs = new AsyncJobManager({ retentionMs: 0 });
		managers.add(jobs);
		jobs.registerDeliverySink(MAIN_AGENT_ID, () => {});
		vi.spyOn(executor, "runSubagentFollowUpTurn").mockImplementation(async (options): Promise<SingleResult> => ({
			index: 0,
			id: options.id,
			agent: options.id,
			agentSource: "user",
			task: `${options.id} task`,
			exitCode: 0,
			output: "finished after the restart",
			stderr: "",
			truncated: false,
			durationMs: 5,
			tokens: 0,
			requests: 1,
		}));
		const outcome = await restoreSession({
			sessionManager: {
				getSessionFile: () => file,
				getEntries: () => entries,
				getLeafId: () => leafId,
				appendCustomEntry: resumed.appendCustomEntry.bind(resumed),
				flush: resumed.flush.bind(resumed),
			},
			asyncJobManager: jobs,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession);
		for (const id of outcome.subagents) await jobs.getJob(id)?.promise.catch(() => {});
		await resumed.close();
		return outcome.subagents;
	}

	const leavings: Array<[string, (live: SessionManager, other: string) => Promise<unknown>]> = [
		["a /resume of another session", (live, other) => live.setSessionFile(other)],
		["a whole-session /fork", live => live.fork()],
		["/new", live => live.newSession()],
		["no transition: the user only stops the pool", async live => live.flush()],
	];
	for (const [transition, leave] of leavings) {
		it(`records a stopped pool's workers in the sibling a write the drain of ${transition} moved the session to, so its restore relaunches none`, async () => {
			// If this regresses, the session left is read before the transition drains the session's writes: a rewrite
			// queued as the user leaves meets another session's journal at the file and moves this session to a sibling
			// inside the drain, the sibling is not recorded as left, and the stop writes no discard there. The sibling
			// holds the worker's transcript as the move copied it mid-run, so `omp --restore` of it relaunches a worker
			// of a pool the user stopped; the file the session left now holds the other session.
			using dir = TempDir.createSync("@pi-pool-drain-move-");
			const sessions = path.join(dir.path(), "sessions");
			const other = SessionManager.create(dir.path(), sessions);
			await other.ensureOnDisk();
			other.appendMessage({ role: "user", content: "another session", timestamp: Date.now() });
			await other.flush();
			const otherFile = other.getSessionFile()!;
			await other.close();
			const live = SessionManager.create(dir.path(), sessions);
			recordSessionActivation(live);
			await live.ensureOnDisk();
			live.appendMessage({ role: "user", content: "run the pool", timestamp: Date.now() });
			await live.flush();
			const ownFile = live.getSessionFile()!;
			const { worker, session } = await runningPoolIn(live, "drained");
			await live.flush();
			await writeRunningWorker(ownFile, dir.path(), worker);
			await putAnotherSessionAt(ownFile, dir);
			const notices: SessionPersistenceNotice[] = [];
			live.onPersistenceNotice(notice => notices.push(notice));
			// A rewrite queued as the user leaves (a compaction's, say) runs inside the transition's drain.
			const rewrite = live.rewriteEntries().catch(() => {});
			await leave(live, otherFile);
			await rewrite;
			await stopPool(session, "drained");
			await live.close();

			const sibling = notices[0]?.to ?? "";
			expect(notices).toEqual([{ reason: "replaced", from: ownFile, to: sibling }]);
			const relaunched = await relaunchedByRestoreOf(sibling);
			expect(relaunched).toEqual([]);
			// The session resumed instead holds no pool: no record goes there.
			expect(fs.readFileSync(otherFile, "utf8")).not.toContain("task-launch-discarded");
			// Someone woke the worker after the stop, and a crash cut that turn off: it goes on.
			const later = await SessionManager.open(
				path.join(sibling.slice(0, -".jsonl".length), `${worker}.jsonl`),
				undefined,
				undefined,
				{ suppressBreadcrumb: true },
			);
			await Bun.sleep(5);
			later.appendMessage({ role: "user", content: "one more thing", timestamp: Date.now() });
			await later.flush();
			await later.close();
			expect(await relaunchedByRestoreOf(sibling)).toEqual([worker]);
		});
	}

	it.each<[string, (jobs: AsyncJobManager) => unknown, boolean]>([
		["the session ends", jobs => jobs.closeOwnerJobs("Main", "interactive", ASYNC_JOB_MANAGER_SHUTDOWN_REASON), true],
		["the job manager ends", jobs => jobs.dispose(), true],
		["the user stops the pool", jobs => jobs.cancel("ended", { ownerId: "Main" }), false],
	])("tells a running batch whether %s", async (_how, end, shutdown) => {
		// The executor parks a worker a shutdown cut off, for `omp --restore`, and ends one a user stopped.
		using dir = TempDir.createSync("@pi-pool-shutdown-");
		const live = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		await live.ensureOnDisk();
		live.appendMessage({ role: "user", content: "run the pool", timestamp: Date.now() });
		const { session, signal } = await runningPoolIn(live, "ended");
		const pool = session.asyncJobManager!.getJob("ended")!;

		await end(session.asyncJobManager as AsyncJobManager);
		await pool.promise.catch(() => {});

		expect(signal.aborted).toBe(true);
		expect(signal.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON).toBe(shutdown);
		await live.close();
	});

	it("a stop whose record is refused still ends the pool", async () => {
		using dir = TempDir.createSync("@pi-pool-refused-");
		const live = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		await live.ensureOnDisk();
		live.appendMessage({ role: "user", content: "run the pool", timestamp: Date.now() });
		await live.flush();
		const { session } = await runningPoolIn(live, "refused");
		await live.fork();
		const append = live.appendCustomEntry.bind(live);
		vi.spyOn(live, "appendCustomEntry").mockImplementation((type, data) => {
			if (type === "task-launch-discarded") throw new Error("a project move holds the journal");
			return append(type, data);
		});
		const unhandled: unknown[] = [];
		const listen = (error: unknown) => void unhandled.push(error);
		process.on("unhandledRejection", listen);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		await stopPool(session, "refused");
		await Bun.sleep(20);
		process.off("unhandledRejection", listen);
		expect(session.asyncJobManager!.getJob("refused")?.status ?? "gone").not.toBe("running");
		expect(warn.mock.calls.map(call => call[0])).toContain("workpool: could not record its stopped workers");
		expect(unhandled).toEqual([]);
		await live.close();
	});
});
