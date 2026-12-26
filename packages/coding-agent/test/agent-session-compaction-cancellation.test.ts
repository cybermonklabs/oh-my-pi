import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { Settings } from "../src/config/settings";
import { type AsyncResultEntry, buildAsyncResultBatchMessage } from "../src/session/async-job-delivery";
import { cfgCompactionAutoContinue, cfgCompactionExperimentalContextManagement } from "../src/session/context-settings";
import { convertToLlm, USER_INTERRUPT_LABEL } from "../src/session/messages";
import { SessionMaintenance } from "../src/session/session-maintenance";
import { SessionManager } from "../src/session/session-manager";
import { ContextNotesTool, GrepTool, NewContextTool, ReadTool, type ToolSession } from "../src/tools";
import {
	assistantMessage,
	compactionResult,
	inlineExtensionRunner,
	useSessionHarness,
	userMessage,
} from "./helpers/agent-session-8";
import { gateStoredPromptApply, watchPromptAdmission } from "./helpers/maintenance-guard";
import { rejectionMessage } from "./helpers/rejection";

async function cancellationFrom(promise: Promise<unknown>): Promise<CompactionCancelledError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof CompactionCancelledError) return error;
		throw error;
	}
	throw new Error("Expected compaction cancellation");
}

describe.each([false, true])("AgentSession compaction cancellation source (experimental=%s)", experimental => {
	const harness = useSessionHarness();

	/** Two-turn session; its compaction hook vetoes or answers "compacted" (gated: resolves `started`, awaits `release`). */
	async function createSession(hook: "veto" | "gated" | "pass" = "pass") {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network access is forbidden"));
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		if (hook !== "gated") gate.resolve();
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const usage = { ...assistantMessage().usage, input: 1_000, output: 100, totalTokens: 1_100 };
		sessionManager.appendMessage(userMessage("first turn"));
		sessionManager.appendMessage(assistantMessage("first answer", { usage }));
		sessionManager.appendMessage(userMessage("second turn"));
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("session_before_compact", async event => {
				if (hook === "veto") return { cancel: true };
				started.resolve();
				await gate.promise;
				return { compaction: compactionResult(event.preparation) };
			});
		});
		const settings = {
			"compaction.keepRecentTokens": 1,
			"compaction.experimentalContextManagement": experimental,
		};
		const toolSession: ToolSession = {
			cwd: harness.cwd,
			hasUI: false,
			settings: Settings.isolated(settings),
			sessionManager,
			getSessionId: () => sessionManager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		};
		// Context rollover needs the experiment's full tool set.
		const toolClasses = experimental ? [ReadTool, GrepTool, ContextNotesTool, NewContextTool] : [];
		const tools = toolClasses.map(ToolClass => new ToolClass(toolSession));
		const { session, mock } = harness.create({
			mock: { responses: [{ content: ["result acknowledged"] }] },
			sessionManager,
			settings,
			tools,
			agent: { convertToLlm },
			config: { extensionRunner, builtInToolNames: tools.map(tool => tool.name) },
		});
		return { session, mock, started: started.promise, release: gate.resolve };
	}

	it("leaves extension vetoes unmarked as user interrupts", async () => {
		const { session } = await createSession("veto");
		expect((await cancellationFrom(session.compact())).cause).toBeUndefined();
	});

	it("waits for manual compaction cleanup before starting a replacement prompt", async () => {
		const { session, started, release } = await createSession("gated");
		const cancellation = cancellationFrom(session.compact());
		await started;
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		const abortAndPrompt = session
			.abort({ reason: USER_INTERRUPT_LABEL })
			.then(() => session.prompt("replacement prompt"));

		await Promise.resolve();
		expect(prompt).not.toHaveBeenCalled();
		expect(session.isCompacting).toBe(true);

		release();
		await abortAndPrompt;
		expect(session.isCompacting).toBe(false);
		expect(prompt).toHaveBeenCalledWith("replacement prompt");
		expect((await cancellation).cause).toBe(USER_INTERRUPT_LABEL);
	});

	it("blocks an ordinary prompt until manual compaction cleanup resolves", async () => {
		const { session, started, release } = await createSession("gated");
		// The turn dispatch seam: prompt() must not reach it while compaction holds the agent subscription.
		const agentPrompt = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});
		const compaction = session.compact();
		await started;
		const promptPromise = session.prompt("normal prompt");

		await Promise.resolve();
		await Promise.resolve();
		expect(session.isCompacting).toBe(true);
		expect(agentPrompt).not.toHaveBeenCalled();

		release();
		await compaction;
		await promptPromise;
		expect(agentPrompt).toHaveBeenCalledTimes(1);
	});

	it("reports compacting from the compact() call on, so a prompt sent in the same tick parks", async () => {
		// An RPC client or an extension can send a prompt right after it calls compact(), before the pass's
		// first await settles: the session already reports the compaction, and the prompt waits for it.
		const { session, started, release } = await createSession("gated");
		const agentPrompt = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});
		const admission = watchPromptAdmission();

		const compaction = session.compact();
		expect(session.isCompacting).toBe(true);
		const promptPromise = session.prompt("normal prompt");
		await admission.entered;
		await started;
		expect(admission.settled).toBe(false);
		expect(agentPrompt).not.toHaveBeenCalled();

		release();
		await compaction;
		await promptPromise;
		expect(agentPrompt).toHaveBeenCalledTimes(1);
	});

	it("holds manual compaction's guard while it applies the stored prompt", async () => {
		// A resumed session's stored-prompt apply reads byte ranges from disk: a prompt or a handoff compaction sent while
		// it reads meets the compaction instead of running beside it.
		const { session } = await createSession();
		const order: string[] = [];
		const apply = gateStoredPromptApply(session, order);
		const agentPrompt = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});

		const compaction = session.compact();
		await apply.applying;
		expect(session.isCompacting).toBe(true);
		const admission = watchPromptAdmission();
		const promptPromise = session.prompt("normal prompt");
		const handoff = rejectionMessage(session.compact(undefined, { mode: "handoff" }));
		await admission.entered;
		await Promise.resolve();
		await Promise.resolve();
		expect(admission.settled).toBe(false);

		apply.release();
		await compaction;
		await promptPromise;
		expect(await handoff).toBe("Compaction already in progress");
		// The compaction applies the stored prompt before it compacts; the refused handoff compaction applies none.
		expect(order.slice(0, 2)).toEqual(["apply stored prompt compact", "applied"]);
		expect(order.filter(entry => entry === "apply stored prompt compact")).toHaveLength(1);
		expect(agentPrompt).toHaveBeenCalledTimes(1);
	});

	it("ends a manual compaction cancelled while it applies the stored prompt without aborting the agent", async () => {
		// The TUI's Esc cancels active context maintenance (`abortCompaction`) while the session reports compacting.
		const { session } = await createSession();
		const apply = gateStoredPromptApply(session);
		const abort = vi.spyOn(session, "abort");

		const cancellation = cancellationFrom(session.compact());
		await apply.applying;
		session.abortCompaction("cancelled while the stored prompt was read");
		apply.release();

		const error = await cancellation;
		expect(error.cause).toBe("cancelled while the stored prompt was read");
		// The pass ends before it disconnects from the agent and aborts the session's run.
		expect(abort).not.toHaveBeenCalled();
		expect(session.isCompacting).toBe(false);
		expect(session.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
	});

	it("ends a manual compaction cancelled while it reads the older entries as a cancellation, without aborting the agent", async () => {
		// A second /compact right after a first one has nothing to compact: a cancel during its read of a resumed
		// session's older entries must still end it as a cancellation, not as that refusal.
		const { session } = await createSession();
		await session.compact();
		const manager = session.sessionManager;
		const compactionsBefore = manager.getBranch().filter(entry => entry.type === "compaction").length;
		// The session as a resume reads it from its newest compaction on: its older entries wait for `loadHistory`.
		const reading = Promise.withResolvers<void>();
		const readGate = Promise.withResolvers<void>();
		let loaded = false;
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => loaded);
		vi.spyOn(manager, "loadHistory").mockImplementation(async () => {
			reading.resolve();
			await readGate.promise;
			loaded = true;
		});
		const abort = vi.spyOn(session, "abort");

		const cancellation = cancellationFrom(session.compact());
		await reading.promise;
		session.abortCompaction("cancelled while the older entries were read");
		readGate.resolve();

		const error = await cancellation;
		expect(error.cause).toBe("cancelled while the older entries were read");
		// The pass ends before it disconnects from the agent and aborts the session's run.
		expect(abort).not.toHaveBeenCalled();
		expect(session.isCompacting).toBe(false);
		expect(manager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(compactionsBefore);
	});

	it("releases the session when a cancelled compaction's onError throws, so the next prompt runs", async () => {
		// An extension's `ctx.compact({ onError })` whose callback throws: the cancel still releases the session.
		const { session } = await createSession();
		const apply = gateStoredPromptApply(session);
		const agentPrompt = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});
		const onError = vi.fn((_error: Error) => {
			throw new Error("callback threw");
		});

		const compaction = rejectionMessage(session.compact(undefined, { onError }));
		await apply.applying;
		session.abortCompaction("cancelled while the stored prompt was read");
		apply.release();

		expect(await compaction).toBe("callback threw");
		expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(CompactionCancelledError);
		expect(session.isCompacting).toBe(false);
		await session.prompt("after the cancelled compaction");
		expect(agentPrompt).toHaveBeenCalledTimes(1);
	});

	it("reports a failed read of the older entries to onError and releases the session when onError throws", async () => {
		// A resumed session whose older entries cannot be read: the compaction's onError hears the failure, as it does
		// for every other failure, and a callback that throws keeps no hold on the session.
		const { session } = await createSession();
		const manager = session.sessionManager;
		const isHistoryLoaded = manager.isHistoryLoaded.bind(manager);
		let readFails = true;
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => !readFails && isHistoryLoaded());
		vi.spyOn(manager, "loadHistory").mockImplementation(async () => {
			readFails = false;
			throw new Error("older entries unreadable");
		});
		const agentPrompt = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});
		const abort = vi.spyOn(session, "abort");
		const onError = vi.fn((_error: Error) => {
			throw new Error("callback threw");
		});

		expect(await rejectionMessage(session.compact(undefined, { onError }))).toBe("callback threw");
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]?.[0]?.message).toBe("older entries unreadable");
		// The read runs before the pass touches the agent.
		expect(abort).not.toHaveBeenCalled();
		expect(session.isCompacting).toBe(false);
		await session.prompt("after the failed compaction");
		expect(agentPrompt).toHaveBeenCalledTimes(1);
	});

	if (!experimental) {
		it("delivers an idle async result after manual compaction on the persisted compacted context", async () => {
			const { session, mock, started, release } = await createSession("gated");
			session.yieldQueue.register<AsyncResultEntry>("async-result-repro", { build: buildAsyncResultBatchMessage });
			const originalWait = SessionMaintenance.prototype.waitForContextReplacement;
			const flushStarted = Promise.withResolvers<void>();
			vi.spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(function (
				this: SessionMaintenance,
			) {
				flushStarted.resolve();
				return originalWait.call(this);
			});

			const compaction = session.compact();
			await started;
			const receipt = session.yieldQueue.enqueueWithReceipt<AsyncResultEntry>("async-result-repro", {
				jobId: "job-during-compact",
				result: "JOB_DELIVERY_MARKER",
				job: undefined,
				durationMs: 0,
				epoch: 0,
			});
			try {
				await withTimeout(flushStarted.promise, 2_000, "Idle flush did not reach the compaction barrier");
				await scheduler.yield();
				expect(mock.calls).toHaveLength(0);
			} finally {
				release();
				await compaction;
			}
			await withTimeout(receipt, 2_000, "Async result was not delivered after compaction");
			await session.waitForIdle();
			expect(session.sessionManager.getBranch()).toContainEqual(
				expect.objectContaining({
					type: "custom_message",
					customType: "async-result",
					content: expect.stringContaining("JOB_DELIVERY_MARKER"),
				}),
			);
			expect(mock.calls).toHaveLength(1);
			const request = JSON.stringify(mock.calls[0]?.context);
			expect(request).toContain("compacted");
			expect(request).not.toContain("first turn");
			expect(request).toContain("JOB_DELIVERY_MARKER");
		});
	}

	it("resumes the interrupted turn when compaction rejects after the entry is appended", async () => {
		// Post-append bookkeeping throws, but the entry is committed: the turn the abort cut must still resume.
		const { session } = await createSession();
		cfgCompactionAutoContinue.override(session.settings, true);
		session.agent.state.isStreaming = true;
		vi.spyOn(session, "abort").mockImplementation(async () => {
			session.agent.state.isStreaming = false;
		});
		vi.spyOn(session.agent, "replaceMessages").mockImplementationOnce(() => {
			throw new Error("post-append bookkeeping failed");
		});
		const agentPrompt = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});

		await expect(session.compact()).rejects.toThrow("post-append bookkeeping failed");
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		await session.waitForIdle();
		expect(agentPrompt).toHaveBeenCalledTimes(1);
		expect([agentPrompt.mock.calls[0]?.[0]].flat()).toContainEqual(
			expect.objectContaining({ role: "developer", synthetic: true }),
		);
	});

	if (experimental) {
		it.each(["branch", "disable"] as const)(
			"rejects a rollover when %s changes during an awaited hook",
			async mutation => {
				const { session, started, release } = await createSession("gated");
				const cancellation = cancellationFrom(session.compact());
				await started;
				if (mutation === "branch") session.sessionManager.branch(session.sessionManager.getBranch()[0]!.id);
				else cfgCompactionExperimentalContextManagement.override(session.settings, false);
				release();
				await cancellation;
				expect(session.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
			},
		);

		it("retains saved notes when disabling the experiment before legacy compaction", async () => {
			const { session } = await createSession();
			session.sessionManager.appendCustomEntry("experimental_context_notes", {
				version: 1,
				text: "Preserve the rollback decision.",
			});
			cfgCompactionExperimentalContextManagement.override(session.settings, false);
			expect((await session.compact()).summary).toBe("compacted");
			expect(JSON.stringify(session.agent.state.messages)).toContain("Preserve the rollback decision.");
		});
	}
});
