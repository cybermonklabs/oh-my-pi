/**
 * Contract: a vibe worker's turn runs as a background job whose outcome is the turn's result, so the run of each turn,
 * the first run and a follow-up turn alike, is answered whether the job manager delivered that outcome. A guard
 * failure the result carries then counts as delivered only once the parent took the outcome. A run that fails before
 * it reads that answer leaves no rejection of it unhandled.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { PROBE_TEST_TIMEOUT_MS, runProbe } from "../helpers/probe";

const OWNER = "vibe-parent";

function resultFor(id: string): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "work",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
	};
}

describe("a vibe worker's turn job", () => {
	const managers: AsyncJobManager[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// If this regresses, a vibe worker's turn counts the guard failures its result carries as delivered once the turn
	// returns, though the job's outcome is dead-lettered or evicted before the parent takes it: they reach no sink.
	it.each([
		["first run", "delivered", true],
		["first run", "dead-lettered", false],
		["first run", "evicted", false],
		["follow-up turn", "delivered", true],
		["follow-up turn", "dead-lettered", false],
		["follow-up turn", "evicted", false],
	] as const)(
		"answers its %s whether its result was taken once the job's outcome is %s",
		async (run, outcome, taken) => {
			const manager = new AsyncJobManager({});
			managers.push(manager);
			if (outcome === "delivered") manager.registerDeliverySink(OWNER, () => {});
			const parent = {
				cwd: "/tmp",
				settings: Settings.isolated(),
				asyncJobManager: manager,
				getAgentId: () => OWNER,
				getSessionId: () => "vibe-parent-session",
				getSessionFile: () => null,
				getArtifactsDir: () => null,
				taskDepth: 0,
				enableLsp: false,
			} as unknown as ToolSession;
			const answers = new Map<string, Promise<boolean> | undefined>();
			const firstRun = Promise.withResolvers<void>();
			const followUpTurn = Promise.withResolvers<void>();
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				answers.set("first run", options.resultTaken);
				await firstRun.promise;
				return resultFor(options.id);
			});
			vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
				answers.set("follow-up turn", options.resultTaken);
				await followUpTurn.promise;
				return resultFor(options.id);
			});
			const registry = VibeSessionRegistry.global();
			const spawned = await registry.spawn(parent, { cli: "fast", prompt: "initial work" });
			let jobId = spawned.jobId;
			let release = firstRun.resolve;
			if (run === "follow-up turn") {
				// The worker idles after its first turn, so a message starts a follow-up turn.
				AgentRegistry.global().register({
					id: spawned.id,
					displayName: spawned.id,
					kind: "sub",
					parentId: OWNER,
					session: { isStreaming: false } as unknown as AgentSession,
					status: "idle",
				});
				firstRun.resolve();
				await manager.getJob(spawned.jobId)!.promise;
				const sent = await registry.send(parent, { session: spawned.id, message: "next task" });
				expect(sent.mode).toBe("turn");
				jobId = sent.jobId!;
				release = followUpTurn.resolve;
			}
			// The watch holds the outcome back until the eviction below.
			if (outcome === "evicted") manager.watchJobs([jobId]);
			release();
			await manager.getJob(jobId)!.promise;
			if (outcome === "evicted") manager.evictCompletedJobs();
			await manager.drainDeliveries({ timeoutMs: 500 });
			const unanswered = Promise.withResolvers<"unanswered">();
			setImmediate(() => unanswered.resolve("unanswered"));
			expect(await Promise.race([answers.get(run), unanswered.promise])).toBe(taken);
		},
	);

	// If this regresses, a vibe turn on a subagent worker thread whose run fails before it reads whether the job's
	// outcome was delivered leaves that answer, a call over the worker's link, unobserved: once the link closes, its
	// rejection goes unhandled, and the worker logs it as an error.
	it.each([
		["first run", "first", "Cancelled before start"],
		["follow-up turn", "follow-up", "cannot be revived"],
	] as const)(
		"leaves no rejection unhandled when its %s fails early and the worker's link then closes",
		async (_run, mode, failure) => {
			expect(await runProbe("vibe-early-failure-probe.ts", mode)).toEqual({
				failed: expect.stringContaining(failure),
				unhandled: [],
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);
});
