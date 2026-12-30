/**
 * A payload rejection (413) that ends a retried saga goes from the retry's end to a compaction that frees nothing,
 * whose dead end writes the failed turn so the session file shows why the run stopped (#9235): in goal mode before
 * the error tail, otherwise after it. When the retry's end could not read where the stored branch ends, it did not
 * write that turn and told the user so. Each row holds the dead end to that notice: it writes the turn only when the
 * retry's end did not name it as unsaved. The control is the same run with no read refused: the turn is written once.
 * Outside goal mode the error tail and the dead end each make the run's terminal write of the turn; when both cannot
 * check whether it is saved, or both cannot read the branch end before writing it, the user is told once.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer, turnPersistenceReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";

/** The first request's failure: a server error the retry policy retries, which announces the retry. */
const TRANSIENT = "503 Service Unavailable: upstream connect error";
/** The retried request's failure: a payload rejection no retry sends again. */
const PAYLOAD =
	"413 request body exceeds the configured payload limit (type=invalid_request_error param=request_too_large)";
const REFUSAL = "The stored branch end could not be read";
/** The refusal of the run's terminal write's reads of the session. */
const TERMINAL_REFUSAL = "The terminal write's read of the session was refused";
/** A fallback model with no credential in the session: the chain is consulted for the 413, and cannot switch. */
const FALLBACK = "openai/gpt-4o-mini";
const BOUND_MS = 10_000;

const sessions: AgentSession[] = [];
const stores: AuthStorage[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const store of stores.splice(0)) store.close();
	vi.restoreAllMocks();
});

/**
 * A model registry of its own for each run: the chain walk of one run cools down and suppresses the models it
 * failed on, and a registry shared by the next run would hold its first request back.
 */
async function freshRegistry(): Promise<ModelRegistry> {
	const authStorage = await AuthStorage.create(":memory:");
	stores.push(authStorage);
	authStorage.keys.setRuntime("anthropic", "test-key");
	return new ModelRegistry(authStorage);
}

/**
 * A session whose first request fails with {@link TRANSIENT} and whose retry fails with {@link PAYLOAD}, with no
 * context window and only `shake` to compact with, so the 413's compaction frees nothing and blocks. With `goal`, an
 * active goal takes the 413 through the goal step. With `refuse`, as `fault` says: each read of the branch end inside
 * the retry policy's handling of the 413 is refused (`branch end`); each read of the session's index of written turns
 * inside the run's terminal write is refused (`terminal index`; the retry's end saved the turn, so that write's check
 * reads it); or each read of the branch end inside the run's terminal write is refused (`terminal end`). With `retry`
 * off, the first request fails with {@link PAYLOAD} and no retry runs, so only the run's terminal writes save the turn.
 */
async function payloadRun(
	goal: boolean,
	refuse: boolean,
	fault: "branch end" | "terminal index" | "terminal end" = "branch end",
	retry = true,
) {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected the bundled anthropic model");
	const model = { ...bundled, contextWindow: null };
	const sessionManager = SessionManager.inMemory();
	const modelRegistry = await freshRegistry();
	const messages: AgentMessage[] = [{ role: "user", content: "hello", timestamp: Date.now() } as AgentMessage];
	for (const message of messages) sessionManager.appendMessage(message as never);
	const mock = createMockModel({ id: bundled.id, provider: bundled.provider });
	let requests = 0;
	const agent = new Agent({
		initialState: { model: model as never, systemPrompt: ["Test"], tools: [], messages },
		streamFn: (requested, context, options) => {
			requests++;
			mock.push({ throw: requests === 1 && retry ? TRANSIENT : PAYLOAD });
			return mock.stream(requested, context, options);
		},
	});
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			return {
				compaction: {
					summary: "compacted",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			};
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"compaction.methodOrder": ["shake"],
			"contextPromotion.enabled": false,
			"retry.enabled": retry,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 3,
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: [FALLBACK] },
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	sessions.push(session);
	if (goal) {
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "goal-payload",
				objective: "finish the ongoing work",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
	}
	const notices: Extract<AgentSessionEvent, { type: "notice" }>[] = [];
	const retryEnds: Extract<AgentSessionEvent, { type: "auto_retry_end" }>[] = [];
	// Each event's type (a notice's source with it), so a run that does not settle shows how far it got.
	const trace: string[] = [];
	session.subscribe(event => {
		trace.push(event.type === "notice" ? `notice:${event.source}` : event.type);
		if (event.type === "notice") notices.push(event);
		if (event.type === "auto_retry_end") retryEnds.push(event);
	});

	// Only the reads `fault` names are refused; every other read of the session answers as it does. A read of the
	// branch end (`storedLastMessage`) is refused when it sees the history unloaded.
	let armed = false;
	let refusals = 0;
	const isLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
	const read = sessionManager.readReducer.bind(sessionManager);
	const readingBranchEnd = () =>
		armed && fault !== "terminal index" && (new Error().stack ?? "").includes("storedLastMessage");
	vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => (readingBranchEnd() ? false : isLoaded()));
	vi.spyOn(sessionManager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
		const refusedReducer = fault === "terminal index" ? turnPersistenceReducer : lastMessageReducer;
		if (!armed || args[0] !== refusedReducer) return read(...args);
		refusals++;
		throw new Error(fault === "branch end" ? REFUSAL : TERMINAL_REFUSAL);
	});
	const fromCut = sessionManager.getBranchFromCut.bind(sessionManager);
	vi.spyOn(sessionManager, "getBranchFromCut").mockImplementation(((...args: unknown[]) => {
		if (!armed || fault !== "terminal index") return (fromCut as (...a: unknown[]) => unknown)(...args);
		refusals++;
		throw new Error(TERMINAL_REFUSAL);
	}) as never);
	const handle = TurnRecovery.prototype.handleRetryableError;
	const policy = vi.spyOn(TurnRecovery.prototype, "handleRetryableError");
	policy.mockImplementation(async function (this: TurnRecovery, message, options) {
		armed = refuse && fault === "branch end" && message.errorMessage === PAYLOAD;
		try {
			return await handle.call(this, message, options);
		} finally {
			armed = false;
		}
	});
	let terminalWrites = 0;
	const terminalWrite = TurnRecovery.prototype.persistRunTerminalTurn;
	const terminal = vi.spyOn(TurnRecovery.prototype, "persistRunTerminalTurn");
	terminal.mockImplementation(async function (this: TurnRecovery, message) {
		terminalWrites++;
		armed = refuse && fault !== "branch end";
		try {
			return await terminalWrite.call(this, message);
		} finally {
			armed = false;
		}
	});
	let settled: string;
	try {
		settled = await Promise.race([
			session
				.prompt("work on it")
				.then(() => session.waitForIdle())
				.then(
					() => "settled",
					error => `threw: ${error instanceof Error ? error.message : String(error)}`,
				),
			Bun.sleep(BOUND_MS).then(() => `still pending after ${BOUND_MS} ms`),
		]);
	} finally {
		policy.mockRestore();
		terminal.mockRestore();
	}
	return {
		settled,
		trace,
		requests,
		refusals,
		terminalWrites,
		warnings: session.unsavedRecordWarnings,
		retryEnds: retryEnds.map(({ success, finalError }) => ({ success, finalError })),
		notices: notices.map(({ source, message }) => ({ source, message })),
		stored413: sessionManager
			.getBranchView()
			.filter(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.errorMessage === PAYLOAD,
			).length,
	};
}

describe("a payload rejection's dead end after a retry's end named its failed turn unsaved", () => {
	it.each([{ goal: false }, { goal: true }] as const)(
		"writes the blocked 413 once when no read is refused (control, goal: $goal)",
		async ({ goal }) => {
			const run = await payloadRun(goal, false);
			// A run that did not settle shows the events it got to.
			expect(run.settled === "settled" ? [] : run.trace).toEqual([]);
			expect(run.settled).toBe("settled");
			expect(run.requests).toBe(2);
			expect(run.refusals).toBe(0);
			expect(run.retryEnds).toEqual([{ success: false, finalError: PAYLOAD }]);
			expect(run.stored413).toBe(1);
			expect(run.notices.filter(notice => notice.source === "retry")).toEqual([]);
		},
		60_000,
	);

	it.each([{ goal: false }, { goal: true }] as const)(
		"leaves the 413 unwritten once a retry's end named it as unsaved (goal: $goal)",
		async ({ goal }) => {
			const run = await payloadRun(goal, true);
			expect(run.settled === "settled" ? [] : run.trace).toEqual([]);
			expect(run.settled).toBe("settled");
			expect(run.refusals).toBeGreaterThan(0);
			expect(run.retryEnds).toEqual([{ success: false, finalError: PAYLOAD }]);
			expect(run.notices.filter(notice => notice.source === "retry")).toEqual([
				{
					source: "retry",
					message: `The retry ended, but the session could not read the end of its saved conversation (${REFUSAL}). So it did not save the failed turn (${PAYLOAD}).`,
				},
			]);
			expect(run.stored413).toBe(0);
		},
		60_000,
	);
});

describe("the run's two terminal writes of a blocked 413 outside goal mode", () => {
	it("saves the 413 once and warns of nothing when no read is refused (control)", async () => {
		const run = await payloadRun(false, false, "terminal index");
		expect(run.settled === "settled" ? [] : run.trace).toEqual([]);
		expect(run.terminalWrites).toBe(2);
		expect(run.refusals).toBe(0);
		expect(run.stored413).toBe(1);
		expect(run.notices.filter(notice => notice.source === "retry")).toEqual([]);
		expect(run.warnings).toBe(0);
	}, 60_000);

	it("says once that it could not confirm whether the turn was saved when both writes cannot check it", async () => {
		const run = await payloadRun(false, true, "terminal index");
		expect(run.settled === "settled" ? [] : run.trace).toEqual([]);
		expect(run.terminalWrites).toBe(2);
		expect(run.refusals).toBeGreaterThanOrEqual(2);
		// Neither write could check whether the turn is saved, so neither wrote it, and the warning says so once.
		expect(run.stored413).toBe(0);
		expect(run.notices.filter(notice => notice.source === "retry")).toEqual([
			{
				source: "retry",
				message: `The run ended, but the session could not confirm whether the failed turn (${PAYLOAD}) was saved: ${TERMINAL_REFUSAL}.`,
			},
		]);
		expect(run.warnings).toBe(1);
	}, 60_000);

	it("writes the 413 once with retry off when no read is refused (control)", async () => {
		const run = await payloadRun(false, false, "terminal end", false);
		expect(run.settled === "settled" ? [] : run.trace).toEqual([]);
		expect(run.requests).toBe(1);
		expect(run.terminalWrites).toBe(2);
		expect(run.refusals).toBe(0);
		expect(run.stored413).toBe(1);
		expect(run.notices.filter(notice => notice.source === "retry")).toEqual([]);
		expect(run.warnings).toBe(0);
	}, 60_000);

	it("says once that it did not save the turn when both writes cannot read the branch end (retry off)", async () => {
		const run = await payloadRun(false, true, "terminal end", false);
		expect(run.settled === "settled" ? [] : run.trace).toEqual([]);
		expect(run.requests).toBe(1);
		expect(run.terminalWrites).toBe(2);
		expect(run.refusals).toBeGreaterThan(0);
		expect(run.stored413).toBe(0);
		expect(run.notices.filter(notice => notice.source === "retry")).toEqual([
			{
				source: "retry",
				message: `The run ended, but the session could not read the end of its saved conversation (${TERMINAL_REFUSAL}). So it did not save the failed turn (${PAYLOAD}).`,
			},
		]);
		expect(run.warnings).toBe(1);
	}, 60_000);
});
