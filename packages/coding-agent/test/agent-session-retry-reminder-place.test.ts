import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const activeSessions: AgentSession[] = [];
const sharedDir = TempDir.createSync("pi-retry-reminder-place-");
const sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));

afterAll(() => {
	sharedAuthStorage.close();
	sharedDir.removeSync();
});

afterEach(async () => {
	for (const session of activeSessions.splice(0)) await session.dispose();
	vi.restoreAllMocks();
});

/** A session stored in its own file, whose model answers with `responses` in order. */
function createSession(responses: MockResponse[], overrides: Record<string, unknown> = {}): AgentSession {
	const mock = createMockModel({ responses });
	sharedAuthStorage.keys.setRuntime(mock.provider, "test-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		...overrides,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.create(sharedDir.path(), sharedDir.path()),
		settings,
		modelRegistry: sharedModelRegistry,
		toolRegistry: new Map(),
	});
	activeSessions.push(session);
	return session;
}

/** A newer turn's input, stored while an older run's end waits. */
const NEWER_INPUT = "newer turn's input";

/** The custom type of a display-only row. */
const DISPLAY_ROW = "test.display";

/** A row a test stores while a run's end waits. */
type Store = (sessionManager: SessionManager) => void;

/** Stores a newer turn's input. */
const storeNewerInput: Store = sessionManager => {
	sessionManager.appendMessage({ role: "user", content: NEWER_INPUT, timestamp: Date.now() });
};

/** Stores a display-only custom message, kept out of context, as a fork's flush can while a run ends. */
const storeDisplayRow: Store = sessionManager => {
	sessionManager.appendCustomMessageEntry(DISPLAY_ROW, "A display row", true, undefined, "agent", Date.now(), true);
};

/** Stores a `!!` shell result, kept out of context, as a fork's flush can while a run ends. */
const storeExcludedShellResult: Store = sessionManager => {
	sessionManager.appendMessage({
		role: "bashExecution",
		command: "pwd",
		output: "/tmp",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		excludeFromContext: true,
		timestamp: Date.now(),
	});
};

/** Rows kept out of context that a test stores while a run's end waits. */
const OUT_OF_CONTEXT_ROWS = [
	{ name: "a display-only row", store: storeDisplayRow },
	{ name: "a `!!` shell result", store: storeExcludedShellResult },
];

/** The stored branch's rows in order: inputs, the newer input, reminders, replies (reason, text). */
function storedRows(session: AgentSession): string[] {
	const stored: string[] = [];
	for (const entry of session.sessionManager.getBranch()) {
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user" && message.content === NEWER_INPUT) stored.push(NEWER_INPUT);
		else if (message.role === "user") stored.push("user");
		else if (message.role === "developer") stored.push("reminder");
		else if (message.role === "assistant") {
			const text = message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			stored.push(`reply: ${message.stopReason}: ${text}`);
		}
	}
	return stored;
}

/** How many rows kept out of context the stored branch holds: display-only rows and `!!` shell results. */
function outOfContextRows(session: AgentSession): number {
	let count = 0;
	for (const entry of session.sessionManager.getBranch()) {
		if (entry.type === "custom_message" && entry.customType === DISPLAY_ROW) count++;
		if (entry.type === "message" && entry.message.role === "bashExecution" && entry.message.excludeFromContext) {
			count++;
		}
	}
	return count;
}

/**
 * Holds the first call of `TurnRecovery.prototype[method]` until `release`, once the writes in flight are stored (the
 * end has read where the branch ended by then), and resolves `entered` as it holds.
 */
function holdFirstCall(
	session: AgentSession,
	method: "handleEmptyAssistantStop" | "dropPersistedAssistantTurn" | "dropPersistedAssistantTurnDurably",
): { entered: Promise<void>; release: () => void } {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = false;
	const original = TurnRecovery.prototype[method] as (...args: unknown[]) => Promise<unknown>;
	vi.spyOn(TurnRecovery.prototype, method).mockImplementation(async function (this: TurnRecovery, ...args: unknown[]) {
		if (!held) {
			held = true;
			await session.settleInFlightMessagePersistence();
			entered.resolve();
			await release.promise;
		}
		return original.apply(this, args);
	} as never);
	return { entered: entered.promise, release: () => release.resolve() };
}

/** Runs `prompt` while the first call of `method` holds, storing a row meanwhile with `store`. */
async function runHeld(
	session: AgentSession,
	method: Parameters<typeof holdFirstCall>[1],
	store: Store | undefined,
): Promise<void> {
	const hold = holdFirstCall(session, method);
	const prompt = session.prompt("Answer the question.");
	try {
		await withTimeout(hold.entered, 5_000, `The run's ${method} did not run`);
		store?.(session.sessionManager);
	} finally {
		hold.release();
		await prompt.catch(() => undefined);
		await session.waitForIdle();
	}
}

/**
 * Runs `prompt`, storing a row with `store` once the durable drop's write is done, before the drop goes on: while the
 * drop waits for the write to disk.
 */
async function runWhileDropWritten(session: AgentSession, store: Store | undefined): Promise<void> {
	const discard = SessionManager.prototype.discardEntryDurably;
	let stored = false;
	vi.spyOn(SessionManager.prototype, "discardEntryDurably").mockImplementation(function (
		this: SessionManager,
		...args: Parameters<SessionManager["discardEntryDurably"]>
	) {
		return discard.apply(this, args).then(() => {
			if (store && !stored) {
				stored = true;
				store(this);
			}
		});
	});
	await withTimeout(session.prompt("Answer the question."), 5_000, "The prompt did not settle");
	await session.waitForIdle();
}

/** The model's answers: an empty stop, the retry's answer, and a spare one. */
function emptyStopAnswers(): MockResponse[] {
	return [
		{ content: [], stopReason: "stop", usage: { output: 0, cacheRead: 100 } },
		{ content: ["done"], stopReason: "stop" },
		{ content: ["spare"], stopReason: "stop" },
	];
}

/** Settings under which a `length` stop below the threshold is retried as it is, with the length-stop reminder. */
const LENGTH_STOP_SETTINGS = {
	"compaction.enabled": true,
	"compaction.methodOrder": ["shake"],
	"contextPromotion.enabled": false,
};

/** The model's answers: a `length` stop that spent its output on reasoning, the retry's answer, and a spare one. */
function lengthStopAnswers(): MockResponse[] {
	return [
		{ content: [], stopReason: "length", usage: { output: 50, cacheRead: 100 } },
		{ content: ["done"], stopReason: "stop" },
		{ content: ["spare"], stopReason: "stop" },
	];
}

/**
 * Stores and loads an older turn that stopped at `length` having spent its output on reasoning, as a reopened session
 * holds it: the next prompt recovers it before it sends (`AgentSession.prompt`'s pre-prompt check).
 */
function seedLengthStop(session: AgentSession): void {
	const model = session.model;
	if (!model) throw new Error("The session has no model");
	const input: AgentMessage = { role: "user", content: "An older question.", timestamp: Date.now() - 2 };
	const cut: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "length",
		usage: {
			input: 0,
			output: 50,
			cacheRead: 100,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now() - 1,
	};
	session.sessionManager.appendMessage(input);
	session.sessionManager.appendMessage(cut);
	session.agent.replaceMessages([input, cut]);
}

/** How many reminders the stored branch holds, how many of them after the newer input, and whether it holds that. */
function reminderPlace(session: AgentSession): {
	reminders: number;
	remindersAfterNewer: number;
	newerStored: boolean;
} {
	const stored = storedRows(session);
	const newerAt = stored.indexOf(NEWER_INPUT);
	return {
		reminders: stored.filter(row => row === "reminder").length,
		remindersAfterNewer: newerAt < 0 ? 0 : stored.slice(newerAt + 1).filter(row => row === "reminder").length,
		newerStored: newerAt >= 0,
	};
}

// The empty-stop retry's reminder is stored after the dropped empty turn, where the run's end found the stored branch
// once the run's messages were stored. A newer turn's input stored while the end waits, before its empty-stop handling
// or while the empty turn's drop waits, would read the old reminder stored after it as the newer turn's instruction:
// the live context takes the reminder, and the stored branch does not. The control (no newer input) stores it once.
describe("AgentSession empty-stop reminder place", () => {
	for (const hold of ["handleEmptyAssistantStop", "dropPersistedAssistantTurnDurably"] as const) {
		it.each([false, true])(
			`writes no empty-stop reminder after a newer input (held in ${hold}, newer: %p)`,
			async newerInput => {
				const session = createSession(emptyStopAnswers());
				await runHeld(session, hold, newerInput ? storeNewerInput : undefined);
				expect(reminderPlace(session)).toEqual({
					reminders: newerInput ? 0 : 1,
					remindersAfterNewer: 0,
					newerStored: newerInput,
				});
			},
		);
	}

	// The durable drop writes its marker and copies at once, then waits for the write to disk. A newer turn's input
	// stored during that wait (here once the write is done, before the drop goes on) gets no reminder after it either.
	it.each([false, true])(
		"writes no empty-stop reminder after a newer input stored while the drop is written (newer: %p)",
		async newerInput => {
			const session = createSession(emptyStopAnswers());
			await runWhileDropWritten(session, newerInput ? storeNewerInput : undefined);
			expect(reminderPlace(session)).toEqual({
				reminders: newerInput ? 0 : 1,
				remindersAfterNewer: 0,
				newerStored: newerInput,
			});
		},
	);
});

// The length-stop retry's reminder (`SessionMaintenance.checkCompaction`, a `length` stop below the threshold) is
// stored after the dropped turn on the same terms. A newer turn's input stored while the drop waits gets no reminder
// after it. The control (no newer input) stores the reminder once.
describe("AgentSession length-stop reminder place", () => {
	it.each([false, true])("writes no length-stop reminder after a newer input (newer: %p)", async newerInput => {
		const session = createSession(lengthStopAnswers(), LENGTH_STOP_SETTINGS);
		await runHeld(session, "dropPersistedAssistantTurn", newerInput ? storeNewerInput : undefined);
		expect(storedRows(session)).toEqual(
			newerInput ? ["user", NEWER_INPUT, "reply: stop: done"] : ["user", "reminder", "reply: stop: done"],
		);
	});

	// A prompt first recovers an older turn that stopped at `length` (a reopened session's last turn). That recovery's
	// reminder is stored where the branch ended as the recovery began: input stored while it waits, before the prompt's
	// own input, gets no reminder after it. The control stores the reminder once, before the prompt's input.
	it.each([false, true])(
		"writes no pre-prompt length-stop reminder after a newer input (newer: %p)",
		async newerInput => {
			const session = createSession(lengthStopAnswers().slice(1), LENGTH_STOP_SETTINGS);
			seedLengthStop(session);
			await runHeld(session, "dropPersistedAssistantTurn", newerInput ? storeNewerInput : undefined);
			expect(reminderPlace(session)).toEqual({
				reminders: newerInput ? 0 : 1,
				remindersAfterNewer: 0,
				newerStored: newerInput,
			});
			expect(storedRows(session).slice(0, 3)).toEqual(
				newerInput ? ["user", NEWER_INPUT, "user"] : ["user", "reminder", "user"],
			);
		},
	);
});

// A row kept out of context (a display-only custom message, a `!!` shell result: rows a fork's flush can store while a
// run ends) moves no place: no request carries it. Stored while the end waits, it leaves the reminder stored past the
// dropped turn as without it.
describe("AgentSession retry reminder place with a row kept out of context", () => {
	for (const { name, store } of OUT_OF_CONTEXT_ROWS) {
		it(`writes the empty-stop reminder when ${name} is stored while the end waits`, async () => {
			const session = createSession(emptyStopAnswers());
			await runHeld(session, "handleEmptyAssistantStop", store);
			expect({ outOfContext: outOfContextRows(session), ...reminderPlace(session) }).toEqual({
				outOfContext: 1,
				reminders: 1,
				remindersAfterNewer: 0,
				newerStored: false,
			});
		});

		it(`writes the empty-stop reminder when ${name} is stored while the drop is written`, async () => {
			const session = createSession(emptyStopAnswers());
			await runWhileDropWritten(session, store);
			expect({ outOfContext: outOfContextRows(session), ...reminderPlace(session) }).toEqual({
				outOfContext: 1,
				reminders: 1,
				remindersAfterNewer: 0,
				newerStored: false,
			});
		});

		it(`writes the length-stop reminder when ${name} is stored while the drop waits`, async () => {
			const session = createSession(lengthStopAnswers(), LENGTH_STOP_SETTINGS);
			await runHeld(session, "dropPersistedAssistantTurn", store);
			expect({ outOfContext: outOfContextRows(session), rows: storedRows(session) }).toEqual({
				outOfContext: 1,
				rows: ["user", "reminder", "reply: stop: done"],
			});
		});
	}
});
