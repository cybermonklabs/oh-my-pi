/**
 * An automatic retry that its session skips (`should-continue-false`, or `session-unavailable` while a compaction or a
 * handoff holds the session) and nothing else sends must not end the run on the reply before the failure. The retry
 * has already taken the failed reply out of the agent's context, so a run so skipped ended on the reply before it,
 * and a subagent reported that it ended after a tool result without an answer.
 *
 * The rows run the real `TurnRecovery` on a 429 it prunes, and a host that skips the scheduled continuation as
 * `AgentSession.#scheduleAgentContinue` does. Where the retry still owns the turn, the failure must reach the run's
 * reader (`retainTerminalFailure`, which `AgentSession.getLastAssistantMessage` returns) and an open saga's
 * `auto_retry_end`. Where a newer prompt, a newer run of the same prompt, a user's stop, an abort or a dispose owns
 * it, the skip ends as before: an open saga ends as cancelled, and nothing is retained.
 * `turn-recovery-dropped-retry-session.test.ts` runs the skip in a real session.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import {
	type RecoveryCompactionResult,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// The provider's wait, 1 ms, keeps the backoff short: without one the session guesses a long wait.
const RATE_LIMIT =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}} retry-after-ms=1';
const RETRY_CANCELLED = "Retry cancelled";

type Scheduled = Parameters<TurnRecoveryHost["scheduleAgentContinue"]>[0];
type SessionEvent = Parameters<TurnRecoveryHost["emitSessionEvent"]>[0];

interface Rig {
	recovery: TurnRecovery;
	failed: AssistantMessage;
	scheduled: Scheduled[];
	events: SessionEvent[];
	retained: AssistantMessage[];
	/** What the session is doing when the skip arrives. */
	state: HostState;
	/** Starts a newer prompt (`promptGeneration`). */
	startPrompt(): void;
}

interface HostState {
	abortInProgress: boolean;
	disposed: boolean;
	streaming: boolean;
	/** A run of the same prompt started after the run that met the 429 (`endedLatestRun`). */
	newerRun: boolean;
}

function reply(model: Model, overrides: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...USAGE },
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("a skipped automatic retry ends the run on its failure", () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model claude-sonnet-4-5");
	const route = `${model.provider}/${model.id}`;
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-turn-recovery-dropped-retry-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** A turn whose tool result was followed by a 429; the retry policy has scheduled its retry. */
	async function retryScheduledAfter429(): Promise<Rig> {
		const settings = Settings.isolated({ "retry.baseDelayMs": 1, "retry.maxRetries": 3 });
		const router = new ModelRouter({ registry: modelRegistry, settings });
		const toolTurn = reply(model!, {
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
			stopReason: "toolUse",
		});
		const failed = reply(model!, {
			stopReason: "error",
			errorMessage: RATE_LIMIT,
			errorStatus: 429,
		});
		const agentState: { messages: AgentMessage[] } = {
			messages: [
				{ role: "user", content: "Review this change", timestamp: Date.now() },
				toolTurn,
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: Date.now(),
				},
				failed,
			],
		};
		const scheduled: Scheduled[] = [];
		const events: SessionEvent[] = [];
		const retained: AssistantMessage[] = [];
		let generation = 0;
		const state: HostState = { abortInProgress: false, disposed: false, streaming: false, newerRun: false };
		const host: TurnRecoveryHost = {
			maskSecrets: text => text,
			agent: {
				state: agentState,
				replaceMessages(messages: AgentMessage[]) {
					agentState.messages = messages;
				},
				appendMessage(message: AgentMessage) {
					agentState.messages.push(message);
				},
			} as never,
			sessionManager: {
				getLastModelChangeRole: () => undefined,
				getLatestCompaction: () => null,
				getBranchView: () => [],
				getSessionId: () => "test-session",
			} as never,
			persistedAssistantEntryId: () => undefined,
			settings,
			modelRegistry,
			configWarnings: [],
			model: () => model,
			contextFitsModel: () => true,
			contextTokens: () => 0,
			textOutput: () => "committed",
			thinkingLevel: () => undefined,
			requestedThinkingLevel: () => undefined,
			configuredThinkingLevel: () => undefined,
			requestedModel: () => model,
			modelRouter: () => router,
			thinkingLevelCeiling: () => undefined,
			isDisposed: () => state.disposed,
			isStreaming: () => state.streaming,
			isCompacting: () => false,
			abortInProgress: () => state.abortInProgress,
			streamingEditAbortTriggered: () => false,
			promptGeneration: () => generation,
			promptSequence: () => 0,
			sessionId: () => "test-session",
			emitSessionEvent: async event => {
				events.push(event);
			},
			scheduleAgentContinue: options => {
				scheduled.push(options);
			},
			waitForSessionMessagePersistence: async () => {},
			appendSessionMessage: () => {},
			persistAppendedMessage: () => {},
			messagesStored: async () => {},
			retainTerminalFailure: message => {
				retained.push(message);
			},
			endedLatestRun: message => message === failed && !state.newerRun,
			sessionMessageAlreadyPersisted: () => false,
			forceHeadFold: async () => {},
			resetCurrentResponsesProviderSession: () => {},
			maybeAutoRedeemReset: async () => ({ restored: false }),
			runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
			shakeForRequestBodyReadTimeout: async () => false,
			withBranchTransition: <T>(operation: () => T): T => operation(),
		};
		const recovery = new TurnRecovery(host);
		expect(recovery.isRetryableError(failed)).toBe(true);
		expect(await recovery.handleRetryableError(failed)).toBe(true);
		// The retry pruned the 429: the next request would not carry it.
		expect(agentState.messages.includes(failed)).toBe(false);
		expect(scheduled.map(options => options.source)).toEqual(["automatic-retry"]);
		return {
			recovery,
			failed,
			scheduled,
			events,
			retained,
			state,
			startPrompt: () => {
				generation++;
			},
		};
	}

	/** Skips the first scheduled retry as `AgentSession.#scheduleAgentContinue` does. */
	function skip(rig: Rig, reason = "should-continue-false"): void {
		const [retry] = rig.scheduled;
		retry!.onSkip?.(reason);
	}

	/** Ends the saga as a route stop does, while the retry waits. */
	async function routeStop(rig: Rig): Promise<void> {
		await rig.recovery.endTurnOnRouteStop(rig.failed, {
			code: "no_route",
			reason: "No route serves the run",
			retryable: false,
			route,
		});
	}

	const retryEnds = (rig: Rig) => rig.events.filter(event => event.type === "auto_retry_end");
	// One macrotask: the saga's end settles on resolved promises.
	const settle = () => Bun.sleep(0);

	it.each(["should-continue-false", "session-unavailable"])(
		"a skip for %s with the saga still open ends the saga with the 429 and keeps the 429 as the run's last reply",
		async reason => {
			const rig = await retryScheduledAfter429();

			skip(rig, reason);
			await settle();

			expect(rig.retained).toEqual([rig.failed]);
			expect(retryEnds(rig)).toEqual([
				expect.objectContaining({ success: false, attempt: 1, finalError: RATE_LIMIT }),
			]);
			expect(rig.recovery.isRetrying).toBe(false);
			// No retry follows.
			expect(rig.scheduled).toHaveLength(1);
		},
	);

	it("a skip while the prompt is still in flight (the session reads as streaming) keeps the 429 and ends the saga with it", async () => {
		const rig = await retryScheduledAfter429();
		rig.state.streaming = true;

		skip(rig);
		await settle();

		expect(rig.retained).toEqual([rig.failed]);
		expect(retryEnds(rig)).toEqual([expect.objectContaining({ success: false, attempt: 1, finalError: RATE_LIMIT })]);
	});

	it("a skip after the saga was closed while the retry waited keeps the 429 and publishes no second end", async () => {
		const rig = await retryScheduledAfter429();
		await routeStop(rig);
		expect(rig.scheduled[0]!.shouldContinue?.()).toBe(false);
		expect(retryEnds(rig)).toHaveLength(1);

		skip(rig);
		await settle();

		expect(rig.retained).toEqual([rig.failed]);
		expect(retryEnds(rig)).toHaveLength(1);
	});

	it.each(["should-continue-false", "session-unavailable"])(
		"control: a skip for %s after a newer prompt (a newer prompt generation) retains nothing and ends the saga as cancelled",
		async reason => {
			const rig = await retryScheduledAfter429();
			rig.startPrompt();

			skip(rig, reason);
			await settle();

			expect(rig.retained).toEqual([]);
			expect(retryEnds(rig)).toEqual([expect.objectContaining({ success: false, finalError: RETRY_CANCELLED })]);
			expect(rig.scheduled).toHaveLength(1);
		},
	);

	it("control: a user's stop ends the saga as cancelled, not as a dropped retry", async () => {
		const rig = await retryScheduledAfter429();
		rig.recovery.abortRetry();
		expect(rig.scheduled[0]!.shouldContinue?.()).toBe(false);

		skip(rig);
		await settle();

		expect(rig.retained).toEqual([]);
		expect(retryEnds(rig)).toEqual([expect.objectContaining({ success: false, finalError: RETRY_CANCELLED })]);
	});

	it.each(["abortInProgress", "disposed"] as const)(
		"control: a skip while the session is %s retains nothing and ends the saga as cancelled",
		async flag => {
			const rig = await retryScheduledAfter429();
			rig.state[flag] = true;

			skip(rig);
			await settle();

			expect(rig.retained).toEqual([]);
			expect(retryEnds(rig)).toEqual([expect.objectContaining({ success: false, finalError: RETRY_CANCELLED })]);
		},
	);

	it.each([
		["open", false],
		["closed", true],
	] as const)(
		"control: a newer run of the same prompt started while the retry waited (saga %s); the skip retains nothing",
		async (_saga, closeSaga) => {
			const rig = await retryScheduledAfter429();
			// An extension's `triggerTurn`, an IRC wake or a queued drain starts a run during the backoff: the prompt
			// generation stays, and that run's reply is the answer.
			rig.state.newerRun = true;
			if (closeSaga) await routeStop(rig);
			const endsBefore = retryEnds(rig).length;

			skip(rig);
			await settle();

			expect(rig.retained).toEqual([]);
			// An open saga ends as cancelled, as before; a closed one publishes no second end.
			expect(retryEnds(rig).slice(endsBefore)).toEqual(
				closeSaga ? [] : [expect.objectContaining({ success: false, finalError: RETRY_CANCELLED })],
			);
		},
	);

	it.each(["stale-generation", "aborted", "post-restore-unavailable"])(
		"control: a skip for %s (a newer prompt, an abort, a restore) retains nothing and ends the saga as cancelled",
		async reason => {
			const rig = await retryScheduledAfter429();

			skip(rig, reason);
			await settle();

			expect(rig.retained).toEqual([]);
			expect(retryEnds(rig)).toEqual([expect.objectContaining({ success: false, finalError: RETRY_CANCELLED })]);
			expect(rig.recovery.isRetrying).toBe(false);
			expect(rig.scheduled).toHaveLength(1);
		},
	);

	it.each(["stale-generation", "aborted", "post-restore-unavailable"])(
		"control: a skip for %s after the saga was closed while the retry waited retains nothing and publishes no second end",
		async reason => {
			const rig = await retryScheduledAfter429();
			await routeStop(rig);
			expect(retryEnds(rig)).toHaveLength(1);

			skip(rig, reason);
			await settle();

			expect(rig.retained).toEqual([]);
			expect(retryEnds(rig)).toHaveLength(1);
			expect(rig.recovery.isRetrying).toBe(false);
		},
	);

	it.each(["should-continue-false", "session-unavailable", "stale-generation"])(
		"control: a newer retry was scheduled; this one's skip for %s ends nothing",
		async reason => {
			const rig = await retryScheduledAfter429();
			const newer = reply(model!, {
				stopReason: "error",
				errorMessage: RATE_LIMIT,
				errorStatus: 429,
			});
			expect(await rig.recovery.handleRetryableError(newer)).toBe(true);
			expect(rig.scheduled).toHaveLength(2);
			expect(rig.scheduled[0]!.shouldContinue?.()).toBe(false);

			skip(rig, reason);
			await settle();

			expect(rig.retained).toEqual([]);
			expect(retryEnds(rig)).toEqual([]);
			expect(rig.recovery.isRetrying).toBe(true);
		},
	);
});
