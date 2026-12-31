/**
 * Two holders a compaction must also fit to the history from its cut on (see compaction-live-context-release.test.ts
 * for the rest): a run that stays open after its loop ended keeps that end's session messages for the extension
 * `agent_end` it sends when it ends, and the date/cwd reminder keeps the reminders of the turns the compaction kept,
 * every turn some model is sent counted.
 */
import { describe, expect, it } from "bun:test";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import {
	DateCwdReminderInjector,
	isDateCwdReminderControl,
	renderDateCwdReminder,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import {
	convertMessagesForContextView,
	convertToLlm,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	assistantMessage,
	compactionResult,
	inlineExtensionRunner,
	sonnet,
	useSessionHarness,
} from "../helpers/agent-session-8";

const D14 = "2026-08-14";
const D15 = "2026-08-15";

/** Distinct words, so the tokenizer cannot collapse them. */
function words(count: number): string {
	return Array.from({ length: count }, (_, i) => `w${i * 7919}`).join(" ");
}

/** Three long turns, the first marked OLD-1: a compaction that keeps the last few tokens cuts it. */
function seedOldTurns(manager: SessionManager): void {
	for (let turn = 1; turn <= 3; turn++) {
		manager.appendMessage({ role: "user", content: `OLD-${turn} ${words(400)}`, timestamp: 1_000 + turn * 10 });
		manager.appendMessage(assistantMessage(`answer ${turn} ${words(400)}`, { timestamp: 1_001 + turn * 10 }));
	}
}

const SETTINGS = {
	"compaction.enabled": true,
	"compaction.keepRecentTokens": 50,
	"compaction.thresholdTokens": 300_000,
	"compaction.idleEnabled": false,
	"compaction.autoContinue": false,
	"todo.enabled": false,
};

describe("a compaction fits what the session keeps to the history from its cut on", () => {
	const harness = useSessionHarness();

	it("tells extensions the history from the cut on at the end of a run a compaction ran in while it was open", async () => {
		harness.authStorage.keys.setRuntime("mock", "test-key");
		const registry = new AgentRegistry();
		IrcBus.installGlobal(new IrcBus(registry));
		try {
			const sessionManager = SessionManager.inMemory(harness.cwd);
			seedOldTurns(sessionManager);
			// The session does not await its extension notifications: each test step awaits the one it caused.
			const ends: Array<{ willContinue: boolean; messages: string }> = [];
			let ended = Promise.withResolvers<void>();
			const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
				pi.on("agent_end", event => {
					ends.push({ willContinue: event.willContinue === true, messages: JSON.stringify(event.messages) });
					ended.resolve();
				});
				pi.on("session_before_compact", event => ({ compaction: compactionResult(event.preparation) }));
			});
			const mock = createMockModel({ contextWindow: 400_000, handler: () => ({ content: ["NEW answer"] }) });
			const { session, agent } = harness.create({
				mock,
				model: mock,
				sessionManager,
				agent: {
					convertToLlm,
					initialState: { model: mock, tools: [], messages: sessionManager.buildSessionContext().messages },
				},
				config: {
					agentId: "Main",
					agentRegistry: registry,
					asyncJobManager: new AsyncJobManager({}),
					extensionRunner,
				},
				settings: SETTINGS,
			});
			// A child of Main whose own run is open: Main's run pauses at its loop end and stays open.
			const child = { runStartedAt: Date.now() } as unknown as AgentSessionHandle;
			registry.register({ id: "Child", displayName: "Child", kind: "sub", parentId: "Main", session: child });

			await session.prompt("NEW prompt");
			await session.waitForIdle();
			await ended.promise;
			ended = Promise.withResolvers<void>();
			// Control: the paused run's loop end holds the history it ended with, the turns before the cut included.
			expect(session.isRunActive).toBe(true);
			expect(ends.map(end => end.willContinue)).toEqual([true]);
			expect(ends[0]!.messages).toContain("OLD-1");

			await session.compact();
			expect(JSON.stringify(agent.state.messages)).not.toContain("OLD-1");

			// The child stops without a message: nothing can wake Main's run any more, and it ends.
			registry.setStatus("Child", "idle");
			await session.waitForRunEnd();
			await ended.promise;
			const runEnd = ends.at(-1)!;
			expect(runEnd.willContinue).toBe(false);
			expect(runEnd.messages).toContain("NEW prompt");
			expect(runEnd.messages).not.toContain("OLD-1");
		} finally {
			IrcBus.resetGlobalForTests();
		}
	});

	/**
	 * A reminder the date change placed on an interrupted-thinking note, the last turn, is still after the note once a
	 * compaction kept it. With `between`, a model that is not sent the note runs the compaction or makes the first
	 * request after it, and the next request is made on the first model again.
	 */
	async function keepsNoteReminder(between?: "compaction" | "request"): Promise<void> {
		harness.authStorage.keys.setRuntime("mock", "test-key");
		const sessionManager = SessionManager.inMemory(harness.cwd);
		seedOldTurns(sessionManager);
		sessionManager.appendMessage({ role: "user", content: "LATEST prompt", timestamp: 2_000 });
		sessionManager.appendMessage(assistantMessage("LATEST answer", { timestamp: 2_001 }));
		sessionManager.appendCustomMessageEntry(
			INTERRUPTED_THINKING_MESSAGE_TYPE,
			"THINKING-NOTE",
			false,
			{ interruptedAt: 2_002, provider: "mock", model: "mock", blockCount: 1 },
			"agent",
			2_002,
		);
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("session_before_compact", event => ({ compaction: compactionResult(event.preparation) }));
		});
		const mock = createMockModel({ contextWindow: 400_000 });
		const injector = new DateCwdReminderInjector();
		const { session, agent } = harness.create({
			mock,
			model: mock,
			sessionManager,
			agent: {
				convertToLlm,
				initialState: { model: mock, tools: [], messages: sessionManager.buildSessionContext().messages },
			},
			config: { extensionRunner, dateCwdReminder: injector },
			settings: SETTINGS,
		});
		/**
		 * The main loop's request on `date` and `model`, as sdk.ts makes it: the history as that model is sent it, through
		 * the injector, given the turns some model is sent, each marked with whether this model is.
		 */
		const request = (date: string, model: Model = mock): Message[] =>
			injector.transform(
				{ systemPrompt: ["Test"], messages: convertToLlm(agent.state.messages, model) },
				date,
				"/work",
				() =>
					convertMessagesForContextView(agent.state.messages, model, { anyReader: true }).map(
						({ message, readerOnly }) => ({ message, sent: readerOnly !== true }),
					),
			).messages;
		const noteAt = (messages: Message[]) =>
			messages.findIndex(message => JSON.stringify(message.content).includes("THINKING-NOTE"));
		/** The request sends the note, and right after it the reminder that the date changed. */
		const reminderAfterNote = (messages: Message[]) => {
			const next = messages[noteAt(messages) + 1];
			return (
				noteAt(messages) > -1 &&
				next !== undefined &&
				isDateCwdReminderControl(next) &&
				next.content === renderDateCwdReminder(D15, "/work")
			);
		};

		// Control: the session's model is sent the note (a model that does not read it is not), and a request whose
		// date changed with no new user turn places the new reminder on the note, its last turn.
		expect(noteAt(convertToLlm(agent.state.messages, mock))).toBeGreaterThan(-1);
		expect(noteAt(convertToLlm(agent.state.messages))).toBe(-1);
		request(D14);
		const beforeCompaction = request(D15);
		expect(noteAt(beforeCompaction)).toBeGreaterThan(-1);
		expect(reminderAfterNote(beforeCompaction)).toBe(true);

		if (between === "compaction") {
			// Control: the model the compaction runs on is not sent the note.
			agent.setModel(sonnet());
			expect(noteAt(convertToLlm(agent.state.messages, sonnet()))).toBe(-1);
		}
		await session.compact();
		if (between === "compaction") agent.setModel(mock);
		expect(JSON.stringify(agent.state.messages)).not.toContain("OLD-1");
		expect(JSON.stringify(agent.state.messages)).toContain("THINKING-NOTE");
		// Control: the first request after the compaction is on a model that is not sent the note.
		if (between === "request") expect(noteAt(request(D15, sonnet()))).toBe(-1);

		expect(reminderAfterNote(request(D15))).toBe(true);
	}

	it("keeps a date reminder placed on an interrupted-thinking note that a compaction keeps", () =>
		keepsNoteReminder());

	it("keeps that reminder when the compaction ran on a model that is not sent the note", () =>
		keepsNoteReminder("compaction"));

	it("keeps that reminder when the first request after the compaction is on a model that is not sent the note", () =>
		keepsNoteReminder("request"));
});
