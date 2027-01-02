/**
 * A rate limit that cuts a reply after its text rendered keeps the turn (`continueCommittedText`) and, once the wait is
 * over, stores a continue reminder. Where that reminder follows the turn, it keeps the turn in every rebuilt context
 * whether or not its `continued` mark was stored, so the warning that a reloaded session leaves the turn out, which
 * `omp -p` counts as a failure, must not be given when the mark is lost but the reminder follows. It must still be given
 * when the reminder does not keep the turn: a newer prompt took the session during the wait, the wait was stopped, a run
 * of the same prompt answered during the wait (the reminder then lands after that run), or a kept turn no reminder
 * follows.
 *
 * The rows run the real `TurnRecovery` on a text-only 429 with a store that refuses the patch that marks the turn.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	KEPT_TURN_NOTICE_SOURCE,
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

// The provider's wait, 1 ms, keeps the backoff short. The stop row needs a wait that is still running when it stops.
const RATE_LIMIT =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}} retry-after-ms=1';
const RATE_LIMIT_LONG_WAIT =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}} retry-after-ms=120000';
const SAID = "Here is the first half of the answer";
const MARK_DENIED = "storage refused the patch that marks the kept turn continued";
const FAILED_ENTRY = "entry-failed-turn";

type Scheduled = Parameters<TurnRecoveryHost["scheduleAgentContinue"]>[0];

interface Notice {
	level: string;
	message: string;
	source?: string;
}

interface Rig {
	recovery: TurnRecovery;
	failed: AssistantMessage;
	messages(): AgentMessage[];
	scheduled: Scheduled[];
	notices: Notice[];
	persisted: CustomMessage[];
	patches: number;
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

describe("a kept turn's lost mark is told only when no continue reminder keeps the turn", () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model claude-sonnet-4-5");
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-turn-recovery-kept-turn-reminder-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/**
	 * A text-only reply that a 429 (`errorMessage`) cut after its text, stored as {@link FAILED_ENTRY}, and a store that
	 * refuses the patch marking it `continued`. `duringPatch` runs when the store is asked for the mark, after the retry
	 * checked that its prompt still owns the session and before the wait.
	 */
	function rigFor429(
		options: {
			errorMessage?: string;
			duringPatch?: (rig: { startPrompt(): void; answerInSamePrompt(): void }) => void;
		} = {},
	): Rig {
		const { errorMessage = RATE_LIMIT, duringPatch } = options;
		const settings = Settings.isolated({
			"retry.baseDelayMs": 1,
			"retry.maxDelayMs": 600_000,
			"retry.maxRetries": 3,
		});
		const router = new ModelRouter({ registry: modelRegistry, settings });
		const failed = reply(model!, {
			content: [{ type: "text", text: SAID }],
			stopReason: "error",
			errorMessage,
			errorStatus: 429,
		});
		const agentState: { messages: AgentMessage[] } = {
			messages: [{ role: "user", content: "Explain the change", timestamp: Date.now() }, failed],
		};
		const scheduled: Scheduled[] = [];
		const notices: Notice[] = [];
		const persisted: CustomMessage[] = [];
		let generation = 0;
		const control = {
			startPrompt: () => {
				generation++;
			},
			// An extension's `triggerTurn` or an IRC wake runs and answers during the backoff: the prompt generation stays.
			answerInSamePrompt: () => {
				agentState.messages.push(
					{ role: "user", content: "A job finished", timestamp: Date.now() },
					reply(model!, { content: [{ type: "text", text: "Noted." }] }),
				);
			},
		};
		const rig: Rig = {
			recovery: undefined as never,
			failed,
			messages: () => agentState.messages,
			scheduled,
			notices,
			persisted,
			patches: 0,
		};
		const branch = [
			{ type: "message", id: FAILED_ENTRY, parentId: null, timestamp: new Date().toISOString(), message: failed },
		];
		const host: TurnRecoveryHost = {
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
				getBranchView: () => branch,
				getBranch: () => branch,
				getSessionId: () => "test-session",
				patchEntries: async () => {
					rig.patches++;
					duringPatch?.(control);
					throw new Error(MARK_DENIED);
				},
				lacksPatchOf: () => false,
				getPersistenceFailure: () => undefined,
			} as never,
			persistedAssistantEntryId: message => (message === failed ? FAILED_ENTRY : undefined),
			settings,
			modelRegistry,
			configWarnings: [],
			model: () => model,
			contextFitsModel: () => true,
			contextTokens: () => 0,
			textOutput: () => "committed",
			maskSecrets: text => text,
			thinkingLevel: () => undefined,
			requestedThinkingLevel: () => undefined,
			configuredThinkingLevel: () => undefined,
			requestedModel: () => model,
			modelRouter: () => router,
			thinkingLevelCeiling: () => undefined,
			isDisposed: () => false,
			isStreaming: () => false,
			isCompacting: () => false,
			abortInProgress: () => false,
			streamingEditAbortTriggered: () => false,
			promptGeneration: () => generation,
			promptSequence: () => 0,
			sessionId: () => "test-session",
			emitSessionEvent: async () => {},
			scheduleAgentContinue: options => {
				scheduled.push(options);
			},
			waitForSessionMessagePersistence: async () => {},
			appendSessionMessage: () => {},
			persistAppendedMessage: message => {
				persisted.push(message);
			},
			messagesStored: async () => {},
			retainTerminalFailure: () => {},
			endedLatestRun: () => true,
			sessionMessageAlreadyPersisted: () => false,
			forceHeadFold: async () => {},
			resetCurrentResponsesProviderSession: () => {},
			maybeAutoRedeemReset: async () => ({ restored: false }),
			runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
			shakeForRequestBodyReadTimeout: async () => false,
			withBranchTransition: <T>(operation: () => T): T => operation(),
			emitNotice: (level, message, source) => {
				notices.push({ level, message, source });
			},
		};
		rig.recovery = new TurnRecovery(host);
		return rig;
	}

	const keptTurnNotices = (rig: Rig) => rig.notices.filter(notice => notice.source === KEPT_TURN_NOTICE_SOURCE);
	const reminders = (rig: Rig) =>
		rig
			.messages()
			.filter(
				(message): message is CustomMessage =>
					message.role === "custom" && message.customType === CONTINUE_REMINDER_MESSAGE_TYPE,
			);

	it("a committed-text 429 whose mark the store refuses stores the continue reminder after the turn and gives no kept-turn warning", async () => {
		const rig = rigFor429();
		expect(rig.recovery.isCommittedTextRateLimit(rig.failed)).toBe(true);

		expect(await rig.recovery.handleRetryableError(rig.failed, { continueCommittedText: true })).toBe(true);

		// The store was asked for the mark and refused it.
		expect(rig.patches).toBe(1);
		// The reminder follows the kept turn in the context and was handed to the store, so a reload keeps the turn.
		const messages = rig.messages();
		const at = messages.indexOf(rig.failed);
		expect(at).toBeGreaterThanOrEqual(0);
		expect(reminders(rig)).toHaveLength(1);
		expect(messages[at + 1]).toBe(reminders(rig)[0]);
		expect(rig.persisted).toEqual(reminders(rig));
		expect(keptTurnNotices(rig)).toEqual([]);
		expect(rig.scheduled.map(options => options.source)).toEqual(["automatic-retry"]);
	});

	it("control: a newer prompt that took the session during the wait stores no reminder, and the lost mark is told with the turn's text", async () => {
		const rig = rigFor429({ duringPatch: control => control.startPrompt() });

		await rig.recovery.handleRetryableError(rig.failed, { continueCommittedText: true });

		expect(rig.patches).toBe(1);
		expect(reminders(rig)).toEqual([]);
		expect(rig.persisted).toEqual([]);
		const notices = keptTurnNotices(rig);
		expect(notices).toHaveLength(1);
		expect(notices[0]!.level).toBe("warning");
		expect(notices[0]!.message).toContain(`with the text "${SAID}"`);
		expect(notices[0]!.message).toContain(MARK_DENIED);
		expect(notices[0]!.message).toContain("A reloaded session leaves the turn out.");
	});

	it("control: a run of the same prompt that answered during the wait stands between the turn and the reminder, and the lost mark is told", async () => {
		const rig = rigFor429({ duringPatch: control => control.answerInSamePrompt() });

		await rig.recovery.handleRetryableError(rig.failed, { continueCommittedText: true });

		expect(rig.patches).toBe(1);
		// The reminder is stored, but after the newer run's answer: a reload does not keep the failed turn for it.
		const messages = rig.messages();
		expect(reminders(rig)).toHaveLength(1);
		expect(messages.indexOf(reminders(rig)[0]!)).toBeGreaterThan(messages.indexOf(rig.failed) + 1);
		const notices = keptTurnNotices(rig);
		expect(notices).toHaveLength(1);
		expect(notices[0]!.message).toContain(`with the text "${SAID}"`);
		expect(notices[0]!.message).toContain(MARK_DENIED);
	});

	it("control: a stop during the wait stores no reminder, and the lost mark is told", async () => {
		const rig = rigFor429({ errorMessage: RATE_LIMIT_LONG_WAIT });
		const { recovery } = rig;
		const pending = recovery.handleRetryableError(rig.failed, { continueCommittedText: true });
		// Only resolved promises lie between the refused mark and the start of the two-minute wait, so one macrotask
		// after the refusal the retry is waiting.
		while (rig.patches === 0) await Bun.sleep(0);
		recovery.abortRetry();
		await pending;

		expect(reminders(rig)).toEqual([]);
		expect(keptTurnNotices(rig)).toHaveLength(1);
		expect(keptTurnNotices(rig)[0]!.message).toContain(MARK_DENIED);
	});

	it("control: a kept turn no reminder follows (a retry that keeps the failed turn) tells the lost mark at once", async () => {
		const rig = rigFor429();

		await rig.recovery.handleRetryableError(rig.failed, { preserveFailedTurn: true });

		expect(rig.patches).toBe(1);
		expect(reminders(rig)).toEqual([]);
		expect(keptTurnNotices(rig)).toHaveLength(1);
		expect(keptTurnNotices(rig)[0]!.message).toContain(`with the text "${SAID}"`);
	});
});
