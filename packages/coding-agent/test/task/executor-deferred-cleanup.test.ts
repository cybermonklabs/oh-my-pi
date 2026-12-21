/**
 * Deferred-cleanup outcome contract (issue #9670).
 *
 * When a subagent's teardown (advisor catch-up, session disposal, owner-job
 * reaping) drains past the shared cleanup deadline, `runSubprocess` hands the
 * remaining work off asynchronously. That hand-off MUST NOT rewrite the run's
 * terminal outcome: a successful `yield` stays a success, and a genuinely
 * aborted run stays aborted. Previously the deferral unconditionally forced
 * `aborted`/exitCode 1, so a valid `agent()` result was discarded as
 * `RuntimeError: cleanup exceeded N ms`.
 *
 * The deferred-cleanup path is exercised deterministically with a blocking
 * teardown and a zero grace, so no wall-clock timers are needed.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	type HistoryGuardFailure,
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
	setOrphanedHistoryFailureSink,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { type AgentDefinition, TASK_SUBAGENT_EVENT_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

const baseAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

function assistantStop(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/**
 * Minimal mock session whose teardown (`abort`/`dispose`) can be blocked to
 * force the deferred-cleanup path, and whose first prompt runs `onPrompt` to
 * either yield or trigger a caller-signal abort.
 */
function mockSession(opts: {
	onPrompt: (emit: (event: AgentSessionEvent) => void) => void;
	abort?: () => Promise<void>;
	dispose?: () => Promise<void>;
}): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const state = { messages: [] as AssistantMessage[] };
	const emit = (event: AgentSessionEvent) => {
		// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
		for (const l of [...listeners]) l(event);
	};
	return {
		...createSessionDefaults(),
		state,
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		subscribe: (l: (event: AgentSessionEvent) => void) => {
			listeners.push(l);
			return () => {
				const i = listeners.indexOf(l);
				if (i >= 0) listeners.splice(i, 1);
			};
		},
		prompt: async () => {
			const msg = assistantStop("done");
			state.messages.push(msg);
			emit({ type: "message_end", message: msg } as AgentSessionEvent);
			opts.onPrompt(emit);
			return true;
		},
		getLastAssistantMessage: () => state.messages[state.messages.length - 1],
		hasPendingAsyncWork: () => false,
		getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
		settleAsyncWork: async () => {},
		abort: opts.abort ?? (async () => {}),
		dispose: opts.dispose ?? (async () => {}),
	} as unknown as AgentSession;
}

describe("runSubprocess deferred cleanup outcome (issue #9670)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Runs a one-shot subagent that yields and whose session disposal settles as `dispose` does. */
	async function yieldAndDispose(id: string, dispose: () => Promise<void>, cleanupGraceMs?: number) {
		const eventBus = new EventBus();
		const notices: unknown[] = [];
		eventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, frame => {
			if (isRecord(frame) && isRecord(frame.event) && frame.event.type === "notice") notices.push(frame.event);
		});
		const session = mockSession({
			onPrompt: emit =>
				emit({
					type: "tool_execution_end",
					toolCallId: "yield",
					toolName: "yield",
					result: { content: [], details: { status: "success", data: "done" } },
					isError: false,
				}),
			dispose,
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} as CreateAgentSessionResult);
		let deferredCleanup: Promise<void> | undefined;
		const result = await runSubprocess({
			cwd: "/tmp",
			agent: baseAgent,
			task: "do the work",
			index: 0,
			id,
			keepAlive: false,
			eventBus,
			cleanupGraceMs,
			onCleanupDeferred: completion => {
				deferredCleanup = completion;
			},
		});
		return { result, notices, deferredCleanup: () => deferredCleanup };
	}

	const guardFailures = [
		["a fence met outside its counted guard", SessionHistoryNotLoadedError],
		["an ended history guard", HistoryGuardRevokedError],
	] as const;

	// If this regresses, a history failure of the session's disposal is logged as a warning and the yield stands as
	// a success.
	it.each(guardFailures)("fails the run on %s from disposal inside the cleanup deadline", async (_name, Failure) => {
		const failure = new Failure("dispose the finished task");
		const { result } = await yieldAndDispose(`guard-dispose-${Failure.name}`, async () => {
			throw failure;
		});
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(failure.message);
		expect(result.aborted).toBe(false);
	});

	// If this regresses, a disposal that outlives the cleanup deadline drops its history failure: the run's result
	// already went out, so the process's sink for orphaned guard failures is the place left to report it.
	it.each(guardFailures)(
		"reports %s from disposal that finishes after the cleanup deadline",
		async (_name, Failure) => {
			const failure = new Failure("dispose the deferred task");
			const sunk: HistoryGuardFailure[] = [];
			const restoreSink = setOrphanedHistoryFailureSink((_work, error) => {
				sunk.push(error);
			});
			try {
				const disposal = Promise.withResolvers<void>();
				const { result, notices, deferredCleanup } = await yieldAndDispose(
					`guard-deferred-dispose-${Failure.name}`,
					() => disposal.promise,
					0,
				);
				expect(result.exitCode).toBe(0);
				expect(notices).toEqual([]);
				disposal.reject(failure);
				await deferredCleanup();
				expect(sunk).toEqual([failure]);
				expect(notices).toEqual([
					expect.objectContaining({ level: "error", message: expect.stringContaining(failure.message) }),
				]);
			} finally {
				restoreSink();
			}
		},
	);

	it("keeps a genuinely aborted run aborted when its cleanup is deferred", async () => {
		const controller = new AbortController();
		const abortGate = Promise.withResolvers<void>();
		const session = mockSession({
			// The caller cancels mid-run before any yield: a genuine abort.
			onPrompt: () => controller.abort(),
			// The session's abort cleanup never settles within the grace window.
			abort: () => abortGate.promise,
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		} as CreateAgentSessionResult);

		let deferredCleanup: Promise<void> | undefined;
		const result = await runSubprocess({
			cwd: "/tmp",
			agent: baseAgent,
			task: "do the work",
			index: 0,
			id: "issue-9670-aborted",
			keepAlive: false,
			signal: controller.signal,
			cleanupGraceMs: 0,
			onCleanupDeferred: completion => {
				deferredCleanup = completion;
			},
		});

		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		expect(result.abortReason).toBe("cleanup exceeded 0 ms");
		expect(deferredCleanup).toBeDefined();
		abortGate.resolve();
		await deferredCleanup;
	});
});
