import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
<<<<<<< HEAD
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import type { AgentSessionConfig } from "../src/session/agent-session-types";
import { stubTool, toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";
||||||| 571236a1085b
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSessionConfig } from "../src/session/agent-session-types";
import { useSessionHarness } from "./helpers/agent-session-8";
=======
import { logger } from "@oh-my-pi/pi-utils";
import { type AgentSessionConfig, SHUTDOWN_CONSOLIDATE_BUDGET_MS } from "../src/session/agent-session-types";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";
import { appendConfig, expectEachOnce, FakeBank, heldRequest, messageTexts, turn } from "./hindsight-retain-harness";
>>>>>>> 899836acd5f0

describe("AgentSession concurrent disposal", () => {
	const harness = useSessionHarness();
	const createSession = (config: Partial<AgentSessionConfig> = {}) =>
		harness.create({ config: { agentId: "Main", ...config } }).session;

	afterEach(() => {
		vi.useRealTimers();
		AsyncJobManager.resetForTests();
	});

	it.each([
		["tags an owner's jobs with the shutdown reason before disposing the manager", false],
		["propagates a stop for a subagent's kill dispose so nested children stay terminal", true],
	])("%s", async (_, subagent) => {
		// A process exit cuts off owned jobs; an explicit subagent kill stops its jobs.
		const manager = new AsyncJobManager({ maxRunningJobs: 1 });
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<unknown>();
		manager.register(
			"task",
			"child",
			async ({ signal }) => {
				signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
				started.resolve();
				await aborted.promise;
				return "stopped";
			},
			{ ownerId: subagent ? "Sub" : "Main", agentId: "Child" },
		);
		const session = createSession(
			subagent ? { agentId: "Sub", asyncJobManager: manager } : { ownedAsyncJobManager: manager },
		);

		await started.promise;
		await session.dispose(subagent ? { ownedJobsEnd: "stop" } : undefined);

		const reason = await aborted.promise;
		expect(reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON).toBe(!subagent);
		if (subagent) expect(reason).toBeInstanceOf(DOMException);
		await manager.dispose({ timeoutMs: 1_000 });
	});

	it("starts independent writers together and closes persistence after their barrier", async () => {
		const owned = new AsyncJobManager({ maxRunningJobs: 1, retentionMs: 1_000, onJobComplete: () => {} });
		const order: string[] = [];
		const gate = Promise.withResolvers<void>();
		const writer = (name: string) => async () => {
			order.push(`${name}:start`);
			await gate.promise;
			order.push(`${name}:end`);
		};
		const asyncStarted = Promise.withResolvers<void>();
		vi.spyOn(owned, "dispose").mockImplementation(async () => {
			asyncStarted.resolve();
			await writer("async")();
			return true;
		});
		const session = createSession({ ownedAsyncJobManager: owned });
		const hindsight: HindsightSessionState = Object.create(HindsightSessionState.prototype);
		vi.spyOn(hindsight, "flushRetainQueue").mockImplementation(writer("hindsight"));
		vi.spyOn(hindsight, "retainRemainingTurns").mockImplementation(async () => {
			order.push("hindsight-turns");
		});
		vi.spyOn(hindsight, "dispose").mockImplementation(() => {});
		session.setHindsightSessionState(hindsight);
		const mnemopi: MnemopiSessionState = Object.create(MnemopiSessionState.prototype);
		vi.spyOn(mnemopi, "dispose").mockImplementation(writer("mnemopi"));
		setMnemopiSessionState(session, mnemopi);
		vi.spyOn(session.sessionManager, "close").mockImplementation(async () => {
			order.push("session:close");
		});

		const dispose = session.dispose();
		await asyncStarted.promise;
		await Promise.resolve();
		const startedTogether = [...order].sort();
		gate.resolve();
		await dispose;

		expect(startedTogether).toEqual(["async:start", "hindsight:start", "mnemopi:start"]);
		const closeAt = order.indexOf("session:close");
		for (const end of ["async:end", "hindsight:end", "mnemopi:end"]) {
			expect(closeAt).toBeGreaterThan(order.indexOf(end));
		}
		// Hindsight's final retain reads the transcript once the writers and the run have settled.
		const finalRetainAt = order.indexOf("hindsight-turns");
		expect(finalRetainAt).toBeGreaterThan(order.indexOf("hindsight:end"));
		expect(closeAt).toBeGreaterThan(finalRetainAt);
	});

	it("bounds Hindsight's last retain by the shutdown budget and cancels it", async () => {
		// The retain never settles, so the budget always expires.
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const session = createSession();
		const hindsight: HindsightSessionState = Object.create(HindsightSessionState.prototype);
		vi.spyOn(hindsight, "flushRetainQueue").mockResolvedValue();
		const retain = vi
			.spyOn(hindsight, "retainRemainingTurns")
			.mockImplementation(() => Promise.withResolvers<void>().promise);
		vi.spyOn(hindsight, "dispose").mockImplementation(() => {});
		session.setHindsightSessionState(hindsight);

		await session.dispose({ mnemopiConsolidateTimeoutMs: 20 });

		expect(retain).toHaveBeenCalledTimes(1);
		expect(retain.mock.calls[0][0]?.aborted).toBe(true);
		expect(warn).toHaveBeenCalledWith("Session dispose: Hindsight final retain did not finish", {
			error: "Error: Timed out retaining the last Hindsight turns during dispose",
		});
	});

	it("retains final append turns within the default shutdown budget after a pending write completes", async () => {
		const session = createSession();
		const bank = new FakeBank();
		const hindsight = new HindsightSessionState({
			sessionId: session.sessionManager.getSessionId(),
			client: bank,
			bankId: "bank",
			config: appendConfig({ "hindsight.retainEveryNTurns": 3 }),
			session,
			banksSet: new Set<string>(),
			agentDir: harness.cwd,
		});
		session.setHindsightSessionState(hindsight);
		hindsight.attachSessionListeners();
		const addTurn = (name: string) => {
			const text = `question ${name}`;
			session.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
			session.sessionManager.appendMessage(assistantMessage(`reply to ${text}`));
		};
		for (const name of ["one", "two", "three"]) addTurn(name);
		const pendingWrite = bank.next("pending-retry");
		await hindsight.forceRetainCurrentSession();
		const initial = heldRequest(pendingWrite);
		expect(initial.operationId).toBeDefined();
		const operationId = initial.operationId!;
		expect(hindsight.lastRetainedTurn).toBe(3);
		addTurn("four");

		const retain = vi.spyOn(hindsight, "retainRemainingTurns");
		const retryArmed = Promise.withResolvers<{ delay: number; pending: Promise<void>; signal: AbortSignal }>();
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation((delay, options) => {
			const pending = wait(delay, options);
			if (options?.signal && options.signal === retain.mock.calls[0]?.[0]) {
				retryArmed.resolve({ delay, pending, signal: options.signal });
			}
			return pending;
		});

		vi.useFakeTimers();
		const startedAt = Date.now();
		const dispose = session.dispose();
		try {
			const retry = await retryArmed.promise;
			// This is the real final-retain call: AgentSession already detached and disposed its state.
			expect(session.getHindsightSessionState()).toBeUndefined();
			expect(hindsight.lastRetainedTurn).toBe(3);
			expect(bank.requests).toHaveLength(1);
			expect(bank.operationReads.some(read => read.operationId === operationId && read.status === "pending")).toBe(
				true,
			);

			vi.advanceTimersByTime(100);
			bank.runOperation(operationId);
			// Drive the actual retry or the real disposal deadline, whichever comes first.
			// The former 2 s retry therefore reaches the unchanged 1.5 s cancellation instead of sending.
			vi.advanceTimersByTime(Math.min(retry.delay, SHUTDOWN_CONSOLIDATE_BUDGET_MS) - 100);
			await retry.pending.catch(() => {});
			await dispose;
			expect(bank.requests).toHaveLength(2);

			expect(Date.now() - startedAt).toBeLessThan(SHUTDOWN_CONSOLIDATE_BUDGET_MS);
			expect(retry.signal.aborted).toBe(false);
			expect(retain).toHaveBeenCalledTimes(1);
			const append = bank.requests[1];
			const completedRead = bank.operationReads.find(
				read => read.operationId === operationId && read.status === "completed",
			);
			expect(completedRead).toBeDefined();
			expect(completedRead!.seq).toBeLessThan(append!.seq);
			expect(append!.documentId).toBe(initial.documentId);
			expect(append!.operationId).not.toBe(initial.operationId);
			expect(append!.updateMode).toBe("append");
			expect(messageTexts(append!.content)).toEqual(turn("four"));
			expect(hindsight.lastRetainedTurn).toBe(4);
			expect(bank.maxInFlight).toBe(1);
			vi.advanceTimersByTime(60_000);
			expect(bank.requests).toHaveLength(2);
			expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")]);
		} finally {
			vi.advanceTimersByTime(SHUTDOWN_CONSOLIDATE_BUDGET_MS);
			await dispose;
			vi.useRealTimers();
		}
	});

	it("bounds post-prompt work that ignores abort", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const session = createSession();
		session.trackPostPromptTaskForTests(Promise.withResolvers<void>().promise);

		const dispose = session.dispose();
		for (let i = 0; i < 3; i++) await Promise.resolve();
		vi.advanceTimersByTime(5_000);
		await dispose;

		expect(warn).toHaveBeenCalledWith(
			"Post-prompt tasks still draining at dispose deadline",
			expect.objectContaining({ error: "Error: Timed out draining post-prompt tasks during dispose" }),
		);
	});

	it("clears the owned async manager when its dispose rejects", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const owned = new AsyncJobManager({ maxRunningJobs: 1, retentionMs: 1_000, onJobComplete: () => {} });
		vi.spyOn(owned, "dispose").mockRejectedValue(new Error("async dispose failed"));
		AsyncJobManager.setInstance(owned);

		await createSession({ ownedAsyncJobManager: owned }).dispose();

		expect(AsyncJobManager.instance()).toBeUndefined();
		expect(warn).toHaveBeenCalledWith("Session dispose subsystem failed during parallel teardown", {
			error: "Error: async dispose failed",
		});
	});

	it("keeps the run closed when the cut-off loop ends during dispose", async () => {
		// `/restart` with a subagent mid-tool (#23596): dispose closes the run, then its abort ends the loop.
		// That late `agent_end` reopened the run, and nothing ends a disposed session's run, so the task
		// executor's `while (isRunActive) await waitForRunEnd()` (which resolves at once on dispose) spun.
		const toolStarted = Promise.withResolvers<void>();
		const blockingTool = stubTool("block", async (_id, _args, signal) => {
			toolStarted.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			return { content: [{ type: "text", text: "aborted" }] };
		});
		const { session } = harness.create({
			mock: { responses: [toolCallResponse("block")] },
			tools: [blockingTool],
			config: { agentId: "Sub", agentKind: "sub" },
		});

		const turn = session.prompt("Run the tool.").catch(() => {});
		await toolStarted.promise;
		expect(session.isRunActive).toBe(true);
		await session.dispose({ reason: postmortem.Reason.EXIT });
		await turn;

		expect(session.isRunActive).toBe(false);
	});
});
