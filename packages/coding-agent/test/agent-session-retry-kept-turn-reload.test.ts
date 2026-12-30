/**
 * A failed turn the session keeps in context and continues from instead of
 * sending it again (a rate limit or a stream cut after visible text, a stream
 * cut after a complete tool call, a malformed call), and whose continuation
 * then succeeds, is still in the model context the session rebuilds from its
 * file, as a resume, a reload or a compaction rebuilds it: the continuation
 * picks up from that turn, so without it the model would never see the first
 * half of the answer, or would see a tool result whose call is gone. The file
 * marks such a turn `continued`, and so a turn whose continuations all failed
 * while the live context keeps it; a failed turn the retry replaced stays out
 * of that context. The hidden reminder a continuation appends after the turn
 * (pick up where it stopped) stays exactly
 * where and while the turn does. The primary model's requests run the real
 * provider; only its HTTP client is replaced, so no request leaves the process.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type ImageContent,
	type Model,
	streamSimple,
	type ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, restoreLeftOutTurns } from "@oh-my-pi/pi-coding-agent/session/messages";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { formatShakeSummary, type ShakeResult } from "@oh-my-pi/pi-coding-agent/session/shake-types";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { fsError, installFullDisk } from "./helpers/refusing-session-stores";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import {
	answer,
	branchConversation,
	COMPLETE_TOOL_CALL_FRAMES,
	CONTINUED_ANSWER,
	CONTINUED_TEXT,
	conversation,
	FIRST_TEXT,
	FRESH_TEXT,
	failedTurn,
	HTTP_RATE_LIMIT,
	type KeptTurnSessionOptions,
	MESSAGE_START_FRAME,
	modelConversation,
	OVERLOADED_FRAME,
	PRIMARY,
	type PrimaryAnswer,
	PROVIDER,
	RATE_LIMIT_FRAME,
	renderTurn,
	TEXT_FRAMES,
	TOOL_CALL_ID,
	textFrames,
	useKeptTurnSessions,
} from "./helpers/kept-turn-session";

/** The error a refused read of the stored branch throws in these rows, which the user must be told of. */
const STORED_BRANCH_UNREAD = "The stored branch could not be read";

/** A Gemini answer whose only part is `text`, ending on `finishReason`, as one server-sent event. */
function geminiAnswer(text: string, finishReason: string): string {
	const chunk = {
		candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
	};
	return `data: ${JSON.stringify(chunk)}\n\n`;
}

/** A Gemini chunk whose only part is `text`, with no finish reason: the answer goes on. */
function geminiChunk(text: string): string {
	return `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] } }] })}\n\n`;
}

/** A whole Anthropic answer with no content block: an empty stop. */
const EMPTY_STOP_ANSWER =
	MESSAGE_START_FRAME +
	`event: message_delta\ndata: ${JSON.stringify({
		type: "message_delta",
		delta: { stop_reason: "end_turn", stop_sequence: null },
		usage: { output_tokens: 1 },
	})}\n\n` +
	`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;

/** The conversation shape of each assistant entry of `sessionManager` marked `continued`, in file order. */
function continuedTurns(sessionManager: SessionManager): string[] {
	return sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" && entry.message.continued
				? conversation([entry.message])
				: [],
		);
}

/**
 * The request a session on `model` sends for a next prompt after `messages`, as the provider builds it: the
 * conversion the session's requests go through (the turns a rebuild left out put back where a later turn follows
 * them), then the provider's wire messages, read at its payload hook and aborted before anything goes out. The
 * provider decides what goes out: it drops a failed turn that wrote nothing and sends a stand-in for it, which a
 * rebuilt context marks on the message before the turn it left out.
 */
async function nextRequest(model: Model | undefined, messages: readonly AgentMessage[]): Promise<unknown> {
	if (!model) throw new Error("Expected the session's model");
	const prompt: AgentMessage = { role: "user", content: "And then?", timestamp: 9_999_999_999_999 };
	const controller = new AbortController();
	const payload = Promise.withResolvers<unknown>();
	const stream = streamSimple(
		model,
		{ systemPrompt: ["Test"], messages: convertToLlm(restoreLeftOutTurns([...messages, prompt])), tools: [] },
		{
			apiKey: `${model.provider}-test-key`,
			signal: controller.signal,
			onPayload: body => {
				payload.resolve(body);
				controller.abort();
			},
		},
	);
	void stream.result().then(
		message => payload.reject(new Error(`No request body was built (${message.errorMessage})`)),
		error => payload.reject(error),
	);
	const body = await payload.promise;
	if (body && typeof body === "object" && "messages" in body) return body.messages;
	if (body && typeof body === "object" && "contents" in body) return body.contents;
	throw new Error("Expected a request body with messages or contents");
}

/** A primary turn cut off after {@link FIRST_TEXT}, by the failure the case's continuation follows. */
const CUT = Symbol("cut after its text");

/** What one primary request answers: a turn {@link CUT} off, or a whole answer with this text. */
type PrimaryTurn = typeof CUT | string;

/** A case's session when its primary answers `turns` in order, the last repeating. */
interface PrimarySetup {
	answers: PrimaryAnswer[];
	options: KeptTurnSessionOptions;
}

/** The Anthropic primary, whose cut turns end on `frame` after their text. */
function anthropicPrimary(turns: PrimaryTurn[], frame: string): PrimarySetup {
	return {
		answers: turns.map(turn => ({ stream: turn === CUT ? MESSAGE_START_FRAME + TEXT_FRAMES + frame : answer(turn) })),
		options: {},
	};
}

/**
 * A Gemini primary on the real `google-generative-ai` provider, whose cut
 * turns Gemini rejects as a malformed call (MALFORMED_FUNCTION_CALL) after
 * their text; only its `fetch` is replaced.
 */
function geminiPrimary(turns: PrimaryTurn[]): PrimarySetup {
	const model = getBundledModel("google", "gemini-2.5-flash");
	if (!model) throw new Error("Expected bundled google/gemini-2.5-flash");
	const bodies = turns.map(turn =>
		turn === CUT ? geminiAnswer(FIRST_TEXT, "MALFORMED_FUNCTION_CALL") : geminiAnswer(turn, "STOP"),
	);
	const geminiFetch = async (): Promise<Response> => {
		const body = bodies.length > 1 ? bodies.shift()! : bodies[0]!;
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	return {
		answers: [],
		options: {
			model,
			streamFn: (requested, context, options) =>
				streamGoogle(requested as Model<"google-generative-ai">, context, {
					...options,
					apiKey: `${requested.provider}-test-key`,
					fetch: geminiFetch as FetchImpl,
				}),
		},
	};
}

describe("a kept and continued turn in the context rebuilt from the session file", () => {
	const sessions = useKeptTurnSessions();
	const { runAndReopen } = sessions;
	/** The Gemini primary of the malformed-call rows, with its key set for the case. */
	const malformedCallPrimary = (turns: PrimaryTurn[]): PrimarySetup => {
		sessions.authStorage.keys.setRuntime("google", "google-test-key");
		return geminiPrimary(turns);
	};
	/**
	 * Has `session` aborted (Esc) once the continuation a rate limit's wait scheduled waits its last tick to start,
	 * with its continue reminder the live tail. Returns the abort, once it started.
	 */
	const abortAtScheduledContinuation = (session: AgentSession): (() => Promise<void> | undefined) => {
		const wait = sessions.schedulerWait;
		const advance = wait.getMockImplementation();
		if (!advance) throw new Error("Expected the harness to mock scheduler.wait");
		let aborted: Promise<void> | undefined;
		wait.mockImplementation((delayMs, options) => {
			// The scheduled continuation waits here once the reminder is the live tail.
			const tail = session.agent.state.messages.at(-1);
			if (!aborted && tail?.role === "custom" && tail.customType === CONTINUE_REMINDER_MESSAGE_TYPE) {
				aborted = session.abort();
			}
			return advance(delayMs, options);
		});
		return () => aborted;
	};

	/**
	 * Starts a run of `session` at the core, outside a prompt, and holds that run's end routine at its compaction
	 * check (after a saga it ended, before the run's end is published) while `act` runs. The session is idle once the
	 * run's last request failed, so `act` meets the session before the run's end. Settles once the run ended and the
	 * session is idle.
	 */
	const beforeRunEnd = async (session: AgentSession, act: () => Promise<void>): Promise<void> => {
		const checkEntered = Promise.withResolvers<void>();
		const checkRelease = Promise.withResolvers<void>();
		const check = SessionMaintenance.prototype.checkCompaction;
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(async function (
			this: SessionMaintenance,
			...args
		) {
			checkEntered.resolve();
			await checkRelease.promise;
			return check.apply(this, args);
		});
		const turn = session.agent.prompt("Answer in two parts");
		await checkEntered.promise;
		try {
			await act();
		} finally {
			checkRelease.resolve();
		}
		await turn;
		await session.waitForIdle();
	};

	/** A newer prompt, which the primary answers with {@link FRESH_TEXT}, runs to its answer {@link beforeRunEnd}. */
	const newerPromptBeforeRunEnd = async (session: AgentSession): Promise<void> => {
		const newerAnswered = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				conversation([event.message])[0] === `assistant[text:${FRESH_TEXT}]`
			) {
				newerAnswered.resolve();
			}
		});
		let newer: Promise<boolean> | undefined;
		await beforeRunEnd(session, async () => {
			sessions.answers = [{ stream: answer(FRESH_TEXT) }];
			session.modelRegistry.clearSuppressedSelectors();
			newer = session.prompt("And then?");
			await newerAnswered.promise;
		});
		await newer;
		await session.waitForIdle();
	};

	/**
	 * A session on a new file whose first prompt the primary answers at length, so `/compact` has a turn to
	 * summarize and keeps the recent ones; its next answers are `answers`, and `settings` go over its own.
	 */
	const compactableSession = async (answers: PrimaryAnswer[], settings: Record<string, unknown> = {}) => {
		sessions.answers = [{ stream: answer("An earlier answer. ".repeat(1_500)) }];
		const sessionManager = sessions.createSessionManager();
		const session = await sessions.startSession(sessionManager, {
			settings: { "compaction.keepRecentTokens": 2_000, ...settings },
			compactionSummary: "The earlier question was answered.",
		});
		await session.prompt("An earlier question");
		await session.waitForIdle();
		sessions.answers = answers;
		return { sessionManager, session };
	};

	/**
	 * `/compact` dispatched {@link beforeRunEnd}: it holds the session from its call, and it aborts first, and an
	 * abort waits for the run's end routine ({@link AgentSession.abort}), so it rebuilds the live context after it.
	 * Settles once the compaction ended and the session is idle.
	 */
	const compactBeforeRunEnd = async (session: AgentSession): Promise<void> => {
		let compacted: Promise<unknown> | undefined;
		await beforeRunEnd(session, async () => {
			compacted = session.compact();
			expect(session.isCompacting).toBe(true);
		});
		expect(await compacted).toBeDefined();
		await session.waitForIdle();
	};

	/** A 1x1 PNG. */
	const PIXEL: ImageContent = {
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	};

	/**
	 * A session resumed from a new file that starts with a user message holding {@link PIXEL}, which `/shake images`
	 * strips.
	 */
	const sessionWithImage = async (answers: PrimaryAnswer[]) => {
		const sessionManager = sessions.createSessionManager();
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Look at this" }, PIXEL],
			timestamp: 1,
		});
		sessions.answers = answers;
		const session = await sessions.startSession(sessionManager, {
			messages: sessionManager.buildSessionContext().messages,
		});
		return { sessionManager, session };
	};

	/**
	 * `work`, or a note that it is still pending after 8 s. Deliberate wall clock: a run whose every publication of
	 * its end threw leaves its prompt pending, which only a clock tells from a slow one, and no fake clock settles a
	 * promise the product never settles.
	 */
	const within = <T>(work: Promise<T>, label: string): Promise<T | string> =>
		Promise.race([work, Bun.sleep(8_000).then(() => `${label}: still pending after 8 s`)]);

	/**
	 * Runs a prompt whose answered retry's end throws at its first read of the stored branch on every publication
	 * (a session whose records are partial reads its last message through the reducer, which throws), and counts
	 * the publications that threw and the writes the store refused from then on.
	 */
	const everyPublicationThrows = async (
		sessionManager: SessionManager,
		session: AgentSession,
		continuation: string,
	): Promise<{
		publishThrows: () => number;
		readThrows: () => number;
		refusedWrites: () => number;
		retryNotices: () => readonly string[];
	}> => {
		const publish = TurnRecovery.prototype.publishAnsweredRetry;
		const isHistoryLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
		const readReducer = sessionManager.readReducer.bind(sessionManager);
		const patchEntries = sessionManager.patchEntries.bind(sessionManager);
		let armed = false;
		let publishThrows = 0;
		let readThrows = 0;
		let refusedWrites = 0;
		// What the user is told of the end: a read that threw is reported, not thrown at the caller.
		const retryNotices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "retry") retryNotices.push(event.message);
		});
		vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => (armed ? false : isHistoryLoaded()));
		vi.spyOn(sessionManager, "readReducer").mockImplementation((...args: Parameters<typeof readReducer>) => {
			if (!armed) return readReducer(...args);
			readThrows++;
			throw new Error(STORED_BRANCH_UNREAD);
		});
		vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
			try {
				return await patchEntries(batch);
			} catch (error) {
				refusedWrites++;
				throw error;
			}
		});
		const held = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(async function (
			this: TurnRecovery,
			message?: AssistantMessage,
		) {
			if (!message || conversation([message])[0] !== continuation) return publish.call(this, message);
			armed = true;
			try {
				return await publish.call(this, message);
			} catch (error) {
				publishThrows++;
				throw error;
			} finally {
				armed = false;
			}
		});
		try {
			await within(
				session
					.prompt("Answer in two parts")
					.catch(() => {})
					.then(() => session.waitForIdle()),
				"prompt",
			);
		} finally {
			held.mockRestore();
		}
		return {
			publishThrows: () => publishThrows,
			readThrows: () => readThrows,
			refusedWrites: () => refusedWrites,
			retryNotices: () => retryNotices,
		};
	};

	/**
	 * Right after a `/shake` before the end of a run whose continuations all failed: the live context, which the shake
	 * rebuilt from the file, ends on the turn the run failed on last, as its own message, and a reopen of the file
	 * rebuilds the same context. Its next request is the live one, and holds that turn before the new prompt.
	 */
	const expectShakenContextReopens = async (session: AgentSession, sessionManager: SessionManager) => {
		const endTurn = `assistant[text:${FIRST_TEXT}]`;
		const live = [...session.agent.state.messages];
		const rebuilt = (await sessions.reopen(sessionManager)).buildSessionContext().messages;
		expect(modelConversation(live).at(-1)).toBe(endTurn);
		expect(modelConversation(rebuilt)).toEqual(modelConversation(live));
		const prompt: AgentMessage = { role: "user", content: "And then?", timestamp: 9_999_999_999_999 };
		expect(modelConversation(restoreLeftOutTurns([...rebuilt, prompt])).slice(-2)).toEqual([endTurn, "user"]);
		session.modelRegistry.clearSuppressedSelectors();
		expect(await nextRequest(session.model, rebuilt)).toEqual(await nextRequest(session.model, live));
	};

	// Regression: a rate limit cuts off an answer after its text is on screen,
	// the session waits and the model continues it, and after a resume the
	// model no longer sees the first half of its own answer.
	it("keeps the text of a turn a rate limit cut off, before its continuation", async () => {
		const result = await runAndReopen([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		]);

		expect(result.requests).toBe(2);
		expect(result.rebuilt).toEqual(["user", `assistant[text:${FIRST_TEXT}]`, `assistant[text:${CONTINUED_TEXT}]`]);
		expect(result.rebuilt).toEqual(result.live);
		// The transcript still shows the cut-off turn as recovered, and the file says a turn continued from it.
		expect(result.failedEntry).toMatchObject({
			message: { continued: true, retryRecovery: { status: "recovered" } },
		});
	});

	// Regression: a rate limit cuts off an answer after its text and a complete
	// tool call, the session waits and the model reissues the call, and after a
	// resume the model sees a tool result whose call is gone, and no longer the
	// first half of its answer.
	it("keeps a turn a rate limit cut off after a complete tool call, with its call and result", async () => {
		const result = await runAndReopen([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + COMPLETE_TOOL_CALL_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		]);

		expect(result.requests).toBe(2);
		expect(result.rebuilt).toEqual([
			"user",
			`assistant[text:${FIRST_TEXT} call:${TOOL_CALL_ID}]`,
			`result:${TOOL_CALL_ID}`,
			`assistant[text:${CONTINUED_TEXT}]`,
		]);
		expect(result.rebuilt).toEqual(result.live);
		expect(result.failedEntry).toMatchObject({
			message: { continued: true, retryRecovery: { status: "recovered" } },
		});
	});

	// Regression: the stream is cut after a complete tool call, the session
	// continues the turn from its tool result, and after a resume the model
	// sees a tool result whose call is gone.
	it("keeps a turn a cut stream ended after a complete tool call, with its call and result", async () => {
		const result = await runAndReopen([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + COMPLETE_TOOL_CALL_FRAMES + OVERLOADED_FRAME },
			{ stream: CONTINUED_ANSWER },
		]);

		expect(result.requests).toBe(2);
		expect(result.rebuilt).toEqual([
			"user",
			`assistant[text:${FIRST_TEXT} call:${TOOL_CALL_ID}]`,
			`result:${TOOL_CALL_ID}`,
			`assistant[text:${CONTINUED_TEXT}]`,
		]);
		expect(result.rebuilt).toEqual(result.live);
		expect(result.failedEntry).toMatchObject({
			message: { continued: true, retryRecovery: { status: "recovered" } },
		});
	});

	// Regression: the stream is cut after visible text, the session continues
	// the answer from where it stopped, and after a resume the model sees the
	// continuation with nothing before it.
	it("keeps the text of a turn a cut stream ended, before its continuation", async () => {
		const result = await runAndReopen([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
			{ stream: CONTINUED_ANSWER },
		]);

		expect(result.requests).toBe(2);
		expect(result.rebuilt).toEqual(["user", `assistant[text:${FIRST_TEXT}]`, `assistant[text:${CONTINUED_TEXT}]`]);
		expect(result.rebuilt).toEqual(result.live);
	});

	// Regression: Gemini rejects a call the model wrote as text
	// (MALFORMED_FUNCTION_CALL) after that text is on screen, the session
	// continues with a corrective reminder, and after a resume the model no
	// longer sees what it wrote. Runs the real `google-generative-ai` provider;
	// only its `fetch` is replaced.
	it("keeps the text of a turn a malformed call ended, before its continuation", async () => {
		const model = getBundledModel("google", "gemini-2.5-flash");
		if (!model) throw new Error("Expected bundled google/gemini-2.5-flash");
		sessions.authStorage.keys.setRuntime("google", "google-test-key");
		const geminiAnswers = [geminiAnswer(FIRST_TEXT, "MALFORMED_FUNCTION_CALL"), geminiAnswer(CONTINUED_TEXT, "STOP")];
		let geminiRequests = 0;
		const geminiFetch = async (): Promise<Response> => {
			geminiRequests++;
			const body = geminiAnswers.length > 1 ? geminiAnswers.shift()! : geminiAnswers[0]!;
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};

		const result = await runAndReopen([], {
			model,
			streamFn: (requested, context, options) =>
				streamGoogle(requested as Model<"google-generative-ai">, context, {
					...options,
					apiKey: `${requested.provider}-test-key`,
					fetch: geminiFetch as FetchImpl,
				}),
		});

		expect(geminiRequests).toBe(2);
		expect(result.rebuilt).toEqual(["user", `assistant[text:${FIRST_TEXT}]`, `assistant[text:${CONTINUED_TEXT}]`]);
		expect(result.rebuilt).toEqual(result.live);
		expect(result.failedEntry).toMatchObject({
			message: { continued: true, errorMessage: expect.stringContaining("MALFORMED_FUNCTION_CALL") },
		});
		// The continuation ran outside any retry: nothing in the file says it was retried.
		expect(result.failedEntry).not.toMatchObject({ message: { retryRecovery: expect.anything() } });
	});

	// Regression: a rate limit cuts off an answer and every continuation is
	// refused until the attempts are spent. The live session keeps the kept
	// turn and its reminder, sends them with the next prompt, and a Retry asks
	// again for the continuation that failed; after a resume the reopened file
	// held neither, and a Retry asked again from the prompt.
	it("keeps a kept turn whose continuations all failed after a reopen, as live, and a retry after a resume continues from it", async () => {
		const first = await runAndReopen([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			HTTP_RATE_LIMIT,
		]);
		expect(first.failedEntry).toMatchObject({ message: { retryRecovery: { status: "superseded" } } });
		// The live session still holds the kept turn and its reminder once its saga failed, and sends them with the
		// next prompt; the reopened file sends the same request.
		const model = first.session.model;
		expect(await nextRequest(model, first.reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(model, first.session.agent.state.messages),
		);

		sessions.answers = [{ stream: answer(FRESH_TEXT) }];
		const resumed = await sessions.startSession(first.reopened, {
			messages: first.reopened.buildSessionContext().messages,
		});
		expect(await resumed.retry()).toBe(true);
		await resumed.waitForIdle();
		// The Retry asks again for the failed continuation, after the kept turn and its reminder.
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		expect(modelConversation(sessions.requestMessages.at(-1) ?? [])).toEqual([
			"user",
			keptTurn,
			expect.stringMatching(/^developer:/),
		]);
		const reopened = await sessions.reopen(first.reopened);

		const rebuilt = conversation(reopened.buildSessionContext().messages);
		expect(rebuilt).toEqual(["user", keptTurn, `assistant[text:${FRESH_TEXT}]`]);
		expect(rebuilt).toEqual(conversation(resumed.agent.state.messages));
	});

	// Regression: every continuation of a rate-limited turn is refused until
	// the attempts are spent, and an abort (Esc) lands as that saga's end is
	// published, so the run stops before its failure settles. The live context
	// keeps the kept turn and its reminder, and the next prompt sends them; the
	// saga's end must mark the turn, as the settle that the abort skipped
	// would have marked it, or the context rebuilt from the file leaves both out.
	it("rebuilds a kept turn whose continuations all failed as live after an abort at the saga's end", async () => {
		sessions.answers = [{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME }, HTTP_RATE_LIMIT];
		const sessionManager = sessions.createSessionManager();
		const session = await sessions.startSession(sessionManager);
		let aborted: Promise<void> | undefined;
		session.subscribe(event => {
			if (event.type === "auto_retry_end" && !event.success && !aborted) aborted = session.abort();
		});
		await session.prompt("Answer in two parts");
		await session.waitForIdle();
		expect(aborted).toBeDefined();
		await aborted;
		await session.waitForIdle();
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		expect(modelConversation(session.agent.state.messages).slice(0, 3)).toEqual([
			"user",
			keptTurn,
			expect.stringMatching(/^developer:/),
		]);

		const reopened = await sessions.reopen(sessionManager);
		expect(continuedTurns(reopened)).toEqual([keptTurn]);
		expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);
	});

	// Regression: a cut stream whose continuations are cut too, until the
	// continuation cap ends the run on the error. The live context keeps every
	// turn a continuation went out from, with its reminder, and the next prompt
	// sends them: each is marked `continued`. The turn the cap ended on, which
	// no continuation went out from, is not.
	it("marks the turns cut streams ended when every continuation failed, as the live context keeps them", async () => {
		const result = await runAndReopen([{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME }]);

		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		expect(result.requests).toBe(4);
		expect(result.live).toEqual(["user", keptTurn, keptTurn, keptTurn, keptTurn]);
		expect(continuedTurns(result.reopened)).toEqual([keptTurn, keptTurn, keptTurn]);
	});

	// Regression: an abort (Esc) while a cut stream's continuation streams
	// ends the run with the kept turn and its reminder in the live context,
	// and the next prompt sends them; the end marked nothing, so the
	// reopened request left the reminder out. The run's end marks the turn
	// now. `/compact` then rebuilds the live context, and a later turn that
	// no new prompt starts must leave the context rebuilt from the file the
	// live one: it once marked a kept turn the live context had dropped.
	it("marks a kept turn when an Esc ends its continuation, and rebuilds the live context after a compaction", async () => {
		sessions.answers = [
			{ stream: answer("An earlier answer. ".repeat(1_500)) },
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
			{ stream: MESSAGE_START_FRAME + textFrames(" and"), held: true },
			{ stream: CONTINUED_ANSWER },
		];
		const sessionManager = sessions.createSessionManager();
		const session = await sessions.startSession(sessionManager, {
			settings: { "compaction.keepRecentTokens": 2_000 },
			compactionSummary: "The earlier question was answered.",
		});
		await session.prompt("An earlier question");
		await session.waitForIdle();
		const prompt = session.prompt("Answer in two parts");
		await sessions.answerHeld;
		await session.abort();
		await prompt;
		await session.waitForIdle();
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		const liveAfterEsc = modelConversation(session.agent.state.messages);
		expect(liveAfterEsc[liveAfterEsc.indexOf(keptTurn) + 1]).toMatch(/^developer:/);
		const afterEsc = await sessions.reopen(sessionManager);
		expect(continuedTurns(afterEsc)).toEqual([keptTurn]);
		expect(await nextRequest(session.model, afterEsc.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);

		await session.compact();
		const compacted = modelConversation(session.agent.state.messages);
		const afterCompaction = await sessions.reopen(sessionManager);
		expect(modelConversation(afterCompaction.buildSessionContext().messages)).toEqual(compacted);

		await session.sendCustomMessage({ customType: "go-on", content: "Go on.", display: true }, { triggerTurn: true });
		await session.waitForIdle();

		const live = modelConversation(session.agent.state.messages);
		expect(live.at(-1)).toBe(`assistant[text:${CONTINUED_TEXT}]`);
		const reopened = await sessions.reopen(sessionManager);
		expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(live);
		expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);
	});

	// Regression: cut streams end the run at the continuation cap, `/retry`
	// continues from the turns the continuations kept, and after a resume the
	// model no longer sees them: the run's error had forgotten them before
	// the retry succeeded.
	it("marks the kept turns a manual retry continued from after the run ended at its cap", async () => {
		const cut = (text: string) => ({ stream: MESSAGE_START_FRAME + textFrames(text) + OVERLOADED_FRAME });
		sessions.answers = [cut("One."), cut("Two."), cut("Three."), cut("Four."), { stream: CONTINUED_ANSWER }];
		const sessionManager = sessions.createSessionManager();
		const session = await sessions.startSession(sessionManager);
		await session.prompt("Answer in two parts");
		await session.waitForIdle();
		expect(sessions.requests).toBe(4);

		expect(await session.retry()).toBe(true);
		await session.waitForIdle();

		const kept = ["assistant[text:One.]", "assistant[text:Two.]", "assistant[text:Three.]"];
		const live = conversation(session.agent.state.messages);
		expect(live).toEqual(["user", ...kept, `assistant[text:${CONTINUED_TEXT}]`]);
		const reopened = await sessions.reopen(sessionManager);
		expect(conversation(reopened.buildSessionContext().messages)).toEqual(live);
		expect(continuedTurns(reopened)).toEqual(kept);
	});

	// Regression: an abort (Esc) lands after a rate limit's wait, once the
	// continuation it scheduled waits its last tick to start, so the live
	// context ends on the kept turn and its continue reminder. `/retry` then
	// dropped the kept turn and sent the reminder alone, asking the model to
	// continue text it could not see.
	it("continues from the kept turn and its reminder on a retry after the continuation was cancelled", async () => {
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const sessionManager = sessions.createSessionManager();
		const session = await sessions.startSession(sessionManager);
		const aborted = abortAtScheduledContinuation(session);
		await session.prompt("Answer in two parts");
		await session.waitForIdle();
		await aborted();
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		const reminder = expect.stringMatching(/^developer:/);
		expect(sessions.requests).toBe(1);
		expect(modelConversation(session.agent.state.messages)).toEqual(["user", keptTurn, reminder]);

		expect(await session.retry()).toBe(true);
		await session.waitForIdle();

		expect(sessions.requests).toBe(2);
		expect(modelConversation(sessions.requestMessages.at(-1) ?? [])).toEqual(["user", keptTurn, reminder]);
		const live = modelConversation(session.agent.state.messages);
		expect(live).toEqual(["user", keptTurn, reminder, `assistant[text:${CONTINUED_TEXT}]`]);
		const reopened = await sessions.reopen(sessionManager);
		expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(live);
		expect(continuedTurns(reopened)).toEqual([keptTurn]);
	});

	// Regression: that abort ends the retry saga with the kept turn and its
	// reminder in the live context, and the next prompt sends them; the saga's
	// end marked nothing, so the context rebuilt from the file left both out.
	it("rebuilds the kept turn and its reminder as live after the continuation was cancelled", async () => {
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const sessionManager = sessions.createSessionManager();
		const session = await sessions.startSession(sessionManager);
		const aborted = abortAtScheduledContinuation(session);
		await session.prompt("Answer in two parts");
		await session.waitForIdle();
		await aborted();
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		expect(sessions.requests).toBe(1);
		expect(modelConversation(session.agent.state.messages)).toEqual([
			"user",
			keptTurn,
			expect.stringMatching(/^developer:/),
		]);

		const reopened = await sessions.reopen(sessionManager);
		expect(continuedTurns(reopened)).toEqual([keptTurn]);
		expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);
	});

	// A stream cut after text is continued outside any retry; that
	// continuation is cut by a rate limit after its text, which a retry
	// continues. The one successful turn continued from both and closes the
	// retry: both marks and the retry's note go to the file in one write (a
	// rewrite, or one appended `entry_patch` record in a build that has them).
	it("marks both turns with one write when one turn continues a stream cut and a retry", async () => {
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + textFrames("One.") + OVERLOADED_FRAME },
			{ stream: MESSAGE_START_FRAME + textFrames("Two.") + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const sessionManager = sessions.createSessionManager();
		const writes: Array<{ mock: { calls: unknown[] } }> = [vi.spyOn(sessionManager, "rewriteEntries")];
		const patching = sessionManager as unknown as { patchEntries?: (...args: never[]) => unknown };
		if (patching.patchEntries) {
			writes.push(vi.spyOn(patching as { patchEntries: (...args: never[]) => unknown }, "patchEntries"));
		}
		const session = await sessions.startSession(sessionManager);
		await session.prompt("Answer in two parts");
		await session.waitForIdle();

		expect(writes.reduce((count, spy) => count + spy.mock.calls.length, 0)).toBe(1);
		const kept = ["assistant[text:One.]", "assistant[text:Two.]"];
		const live = conversation(session.agent.state.messages);
		expect(live).toEqual(["user", ...kept, `assistant[text:${CONTINUED_TEXT}]`]);
		const reopened = await sessions.reopen(sessionManager);
		expect(conversation(reopened.buildSessionContext().messages)).toEqual(live);
		expect(continuedTurns(reopened)).toEqual(kept);
		const retried = reopened
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.retryRecovery);
		expect(retried).toMatchObject({ message: { content: [{ type: "text", text: "Two." }] } });
	});

	// Regression: a kept turn's continuation states a wait past
	// retry.maxDelayMs, which ends the retry saga without recording its
	// attempts. The live context keeps the kept turn and its reminder, and the
	// next prompt sends them; the saga's end marked nothing, so the context
	// rebuilt from the file left both out.
	it("keeps a kept turn whose continuation stated a wait past retry.maxDelayMs, as live", async () => {
		const result = await runAndReopen([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ ...HTTP_RATE_LIMIT, retryAfterSeconds: 600 },
		]);

		expect(result.failedEntry).toMatchObject({
			message: { content: [{ type: "text", text: FIRST_TEXT }], continued: true },
		});
		const model = result.session.model;
		expect(await nextRequest(model, result.reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(model, result.session.agent.state.messages),
		);
	});

	// Regression guard: a failed tool-call turn the retry replaced (it carries
	// `retryRecovery` and no `continued`) has its entries, its synthetic result
	// included, on the path on disk; the rebuilt context must not bring the
	// turn back, or the model would see a turn its live context dropped.
	it("leaves out a failed tool-call turn the retry replaced", async () => {
		const sessionManager = sessions.createSessionManager();
		const usage: AssistantMessage["usage"] = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const turn = { api: "anthropic-messages", provider: PROVIDER, model: PRIMARY, usage } as const;
		sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "Answer" }], timestamp: 1 });
		sessionManager.appendMessage({
			...turn,
			role: "assistant",
			content: [{ type: "toolCall", id: TOOL_CALL_ID, name: "read", arguments: { path: "/tmp/notes.txt" } }],
			stopReason: "error",
			errorMessage: "503 service unavailable",
			// What the retry writes on a turn it replaced, and on every marked turn of a file written before `continued`.
			retryRecovery: {
				kind: "auto-retry",
				status: "recovered",
				attempt: 1,
				recoveredAt: "2026-11-19T00:00:00.000Z",
				recovery: "plain",
				note: "error; retried",
			},
			timestamp: 2,
		});
		const syntheticResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: TOOL_CALL_ID,
			toolName: "read",
			content: [{ type: "text", text: "Tool call was not executed" }],
			details: { __synthetic: true, executed: false },
			isError: true,
			timestamp: 3,
		};
		sessionManager.appendMessage(syntheticResult);
		sessionManager.appendMessage({
			...turn,
			role: "assistant",
			content: [{ type: "text", text: CONTINUED_TEXT }],
			stopReason: "stop",
			timestamp: 4,
		});
		const reopened = await sessions.reopen(sessionManager);

		const rebuilt = conversation(reopened.buildSessionContext().messages);
		expect(rebuilt.filter(message => message.startsWith("assistant"))).toEqual([`assistant[text:${CONTINUED_TEXT}]`]);
	});

	describe.each([
		{
			cut: "a cut stream",
			primary: (turns: PrimaryTurn[]) => anthropicPrimary(turns, OVERLOADED_FRAME),
			retried: false,
		},
		{
			cut: "a rate limit",
			primary: (turns: PrimaryTurn[]) => anthropicPrimary(turns, RATE_LIMIT_FRAME),
			retried: true,
		},
		{
			cut: "a malformed call",
			primary: malformedCallPrimary,
			retried: false,
		},
	])("a turn $cut ended after its text", ({ primary, retried }) => {
		const keptConversation = ["user", `assistant[text:${FIRST_TEXT}]`, `assistant[text:${CONTINUED_TEXT}]`];

		// The marker changes nothing on screen: after a reload the transcript
		// draws the kept turn as it drew it live (a cut stream or a malformed
		// call as its error, a rate limit as the retried note).
		it("is drawn after a reload as it was drawn live", async () => {
			const { answers, options } = primary([CUT, CONTINUED_TEXT]);
			const result = await runAndReopen(answers, options);
			const live = failedTurn(sessions.drawnTurns(result.session));
			const reloaded = failedTurn(result.reopened.buildSessionContext({ transcript: true }).messages);
			if (!live || !reloaded) throw new Error("Expected the kept turn live and in the reloaded transcript");

			const lines = renderTurn(reloaded);
			expect(lines).toEqual(renderTurn(live));
			expect(lines.some(line => line.includes(FIRST_TEXT))).toBe(true);
			expect(lines.some(line => line.includes("retried"))).toBe(retried);
			expect(lines.some(line => line.includes("Error:"))).toBe(!retried);
		});

		// Regression: after a resume, the next request no longer carries the
		// first half of the answer the continuation finished.
		it("is sent to the model again after a resume", async () => {
			const { answers, options } = primary([CUT, CONTINUED_TEXT, FRESH_TEXT]);
			const result = await runAndReopen(answers, options);
			// The resume builds the live context from the file, as the CLI's `--resume` does.
			const resumed = await sessions.startSession(result.reopened, {
				...options,
				messages: result.reopened.buildSessionContext().messages,
			});

			await resumed.prompt("And then?");
			await resumed.waitForIdle();

			expect(conversation(sessions.requestMessages.at(-1) ?? [])).toEqual([...keptConversation, "user"]);
			const reopened = await sessions.reopen(result.reopened);
			const rebuilt = conversation(reopened.buildSessionContext().messages);
			expect(rebuilt).toEqual([...keptConversation, "user", `assistant[text:${FRESH_TEXT}]`]);
			expect(rebuilt).toEqual(conversation(resumed.agent.state.messages));
		});

		// Regression: a compaction after the continuation keeps the turn's prompt
		// and what follows it, yet the context it rebuilds drops the kept turn.
		// The earlier answer is long and the kept-recent budget small, so the
		// cut falls on the prompt of the kept turn.
		it("stays in the kept region of a compaction after its continuation", async () => {
			const { answers, options } = primary(["An earlier answer. ".repeat(1_500), CUT, CONTINUED_TEXT]);
			const result = await runAndReopen(answers, {
				...options,
				prompts: ["An earlier question", "Answer in two parts"],
				settings: { "compaction.keepRecentTokens": 2_000 },
				compactionSummary: "The earlier question was answered.",
			});

			await result.session.compact();

			const live = conversation(result.session.agent.state.messages);
			expect(live).toEqual(keptConversation);
			const reopened = await sessions.reopen(result.session.sessionManager);
			expect(conversation(reopened.buildSessionContext().messages)).toEqual(live);
			const entries = reopened.getEntries();
			const compaction = entries.findLast(entry => entry.type === "compaction");
			const prompt = entries.findLast(entry => entry.type === "message" && entry.message.role === "user");
			expect(compaction).toMatchObject({ firstKeptEntryId: prompt?.id });
		});
	});

	describe.each([
		{
			continuation: "the stream-stall continuation",
			primary: (turns: PrimaryTurn[]) => anthropicPrimary(turns, OVERLOADED_FRAME),
		},
		{
			continuation: "the rate-limit continuation",
			primary: (turns: PrimaryTurn[]) => anthropicPrimary(turns, RATE_LIMIT_FRAME),
		},
		{
			continuation: "the malformed-call continuation",
			primary: malformedCallPrimary,
		},
	])("the reminder $continuation sends after the kept turn", ({ primary }) => {
		const reminder = expect.stringMatching(/^developer:/);
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		const continuation = `assistant[text:${CONTINUED_TEXT}]`;

		// Regression: the reminder lived only in the live context, so after a
		// reload the model read the continuation right after the kept turn, with
		// nothing between them that asked for it.
		it("stays between the kept turn and its continuation after a reload, as it is live", async () => {
			const { answers, options } = primary([CUT, CONTINUED_TEXT]);
			const result = await runAndReopen(answers, options);

			const live = modelConversation(result.session.agent.state.messages);
			expect(live).toEqual(["user", keptTurn, reminder, continuation]);
			// The continuation's own request carried it in that place.
			expect(modelConversation(sessions.requestMessages.at(-1) ?? [])).toEqual(live.slice(0, -1));
			expect(modelConversation(result.reopened.buildSessionContext().messages)).toEqual(live);
			expect(branchConversation(result.reopened)).toEqual([
				"user",
				keptTurn,
				`custom:${CONTINUE_REMINDER_MESSAGE_TYPE}`,
				continuation,
			]);
		});

		// The reminder became a hidden custom message so the file can hold it:
		// the model must still get the developer message it got before, and the
		// transcript must still draw nothing for it.
		it("reaches the model as the developer message it was before the file held it", async () => {
			const { answers, options } = primary([CUT, CONTINUED_TEXT]);
			const result = await runAndReopen(answers, options);

			const hidden = result.session.agent.state.messages.find(
				message => message.role === "custom" && message.customType === CONTINUE_REMINDER_MESSAGE_TYPE,
			);
			if (hidden?.role !== "custom" || typeof hidden.content !== "string") {
				throw new Error("Expected the continue reminder as a custom message in the live context");
			}
			expect(hidden.display).toBe(false);
			const developer: AgentMessage = {
				role: "developer",
				content: [{ type: "text", text: hidden.content }],
				attribution: "agent",
				timestamp: hidden.timestamp,
			};
			expect(convertToLlm([hidden])).toEqual(convertToLlm([developer]));
		});

		// Regression: after a resume, the next request carried the kept turn and
		// its continuation without the reminder the model had read between them.
		it("is sent to the model again after a resume", async () => {
			const { answers, options } = primary([CUT, CONTINUED_TEXT, FRESH_TEXT]);
			const result = await runAndReopen(answers, options);
			const live = modelConversation(result.session.agent.state.messages);
			const resumed = await sessions.startSession(result.reopened, {
				...options,
				messages: result.reopened.buildSessionContext().messages,
			});

			await resumed.prompt("And then?");
			await resumed.waitForIdle();

			expect(live).toEqual(["user", keptTurn, reminder, continuation]);
			expect(modelConversation(sessions.requestMessages.at(-1) ?? [])).toEqual([...live, "user"]);
		});

		// Regression: a compaction after the continuation keeps the kept turn and
		// its continuation, and the context it rebuilds drops the reminder between
		// them. The earlier answer is long and the kept-recent budget small, so the
		// cut falls on the prompt of the kept turn.
		it("stays between the kept turn and its continuation after a compaction", async () => {
			const { answers, options } = primary(["An earlier answer. ".repeat(1_500), CUT, CONTINUED_TEXT]);
			const result = await runAndReopen(answers, {
				...options,
				prompts: ["An earlier question", "Answer in two parts"],
				settings: { "compaction.keepRecentTokens": 2_000 },
				compactionSummary: "The earlier question was answered.",
			});
			const kept = modelConversation(result.session.agent.state.messages).slice(-4);
			expect(kept).toEqual(["user", keptTurn, reminder, continuation]);

			await result.session.compact();

			// The summary reaches the model as a user message, then the kept region.
			const live = modelConversation(result.session.agent.state.messages);
			expect(live).toEqual(["user", ...kept]);
			const reopened = await sessions.reopen(result.session.sessionManager);
			expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(live);
		});

		// Regression: every continuation of the kept turn fails and the run ends on the error. The live context keeps
		// the kept turns and their reminders, and the next prompt sends them; the context rebuilt from the file left
		// them out, so a resumed session sent another request.
		it("rebuilds the kept turns and their reminders as live when every continuation failed", async () => {
			const { answers, options } = primary([CUT]);
			const result = await runAndReopen(answers, options);

			expect(sessions.requestMessages.length).toBeGreaterThan(1);
			expect(branchConversation(result.reopened)).toContain(`custom:${CONTINUE_REMINDER_MESSAGE_TYPE}`);
			const model = result.session.model;
			expect(await nextRequest(model, result.reopened.buildSessionContext().messages)).toEqual(
				await nextRequest(model, result.session.agent.state.messages),
			);
		});
	});

	/**
	 * What one primary request of a matrix case answers: the turn cut after {@link FIRST_TEXT} by the case's failure,
	 * {@link CONTINUED_TEXT} whole, more text held open until the request is aborted, an empty stop, or a rate limit
	 * before any output that turn recovery waits out (Anthropic's `rate_limit_error` frame before `message_start`,
	 * which the provider loop does not send again itself; an HTTP 429 is resent there first, and no saga opens).
	 */
	type MatrixStep = "cut" | "continued" | "held" | "empty" | "rateLimited";

	/** A matrix case's primary, and a promise that settles once a held answer waits for the abort. */
	interface MatrixPrimary extends PrimarySetup {
		held: Promise<void>;
	}

	/** The Anthropic primary of a matrix case, whose cut turns end on `frame` after their text. */
	const anthropicMatrixPrimary = (frame: string, steps: readonly MatrixStep[]): MatrixPrimary => ({
		answers: steps.map((step): PrimaryAnswer => {
			switch (step) {
				case "cut":
					return { stream: MESSAGE_START_FRAME + TEXT_FRAMES + frame };
				case "continued":
					return { stream: CONTINUED_ANSWER };
				case "held":
					return { stream: MESSAGE_START_FRAME + textFrames(" and"), held: true };
				case "empty":
					return { stream: EMPTY_STOP_ANSWER };
				case "rateLimited":
					return { stream: RATE_LIMIT_FRAME };
			}
		}),
		options: {},
		held: sessions.answerHeld,
	});

	/** The Gemini primary of a matrix case on the real `google-generative-ai` provider; only its `fetch` is replaced. */
	const geminiMatrixPrimary = (steps: readonly MatrixStep[]): MatrixPrimary => {
		const model = getBundledModel("google", "gemini-2.5-flash");
		if (!model) throw new Error("Expected bundled google/gemini-2.5-flash");
		sessions.authStorage.keys.setRuntime("google", "google-test-key");
		const held = Promise.withResolvers<void>();
		const queue = [...steps];
		const events = (body: string | ReadableStream<Uint8Array>): Response =>
			new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		const geminiFetch = async (_input: unknown, init?: RequestInit): Promise<Response> => {
			const step = queue.length > 1 ? queue.shift()! : queue[0]!;
			switch (step) {
				case "cut":
					return events(geminiAnswer(FIRST_TEXT, "MALFORMED_FUNCTION_CALL"));
				case "continued":
					return events(geminiAnswer(CONTINUED_TEXT, "STOP"));
				case "empty":
					return events(geminiAnswer("", "STOP"));
				case "rateLimited":
					// A per-minute throttle, as Google reports one: an automatic retry waits it out.
					return new Response(
						JSON.stringify({
							error: {
								code: 429,
								message: "Resource has been exhausted (e.g. check quota).",
								status: "RESOURCE_EXHAUSTED",
								details: [
									{
										"@type": "type.googleapis.com/google.rpc.ErrorInfo",
										reason: "RATE_LIMIT_EXCEEDED",
										domain: "googleapis.com",
									},
									{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" },
								],
							},
						}),
						{ status: 429, headers: { "content-type": "application/json" } },
					);
				case "held": {
					const signal = init?.signal ?? undefined;
					return events(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(new TextEncoder().encode(geminiChunk(" and")));
								signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
								held.resolve();
							},
						}),
					);
				}
			}
		};
		return {
			answers: [],
			options: {
				model,
				streamFn: (requested, context, options) =>
					streamGoogle(requested as Model<"google-generative-ai">, context, {
						...options,
						apiKey: `${requested.provider}-test-key`,
						fetch: geminiFetch as FetchImpl,
						providerRetryWait: async () => {},
					}),
			},
			held: held.promise,
		};
	};

	/** Drives a matrix case's session through its prompt to the end of the run. */
	type Drive = (session: AgentSession, held: Promise<void>) => Promise<void>;

	const send: Drive = async session => {
		await session.prompt("Answer in two parts");
		await session.waitForIdle();
	};

	/** An abort (Esc) once the continuation's held answer streams. */
	const escWhileStreaming: Drive = async (session, held) => {
		const prompt = session.prompt("Answer in two parts");
		await held;
		await session.abort();
		await prompt;
		await session.waitForIdle();
	};

	/** An abort (Esc) on `event`, once: the run stops on it. */
	const escOn =
		(event: (event: AgentSessionEvent) => boolean): Drive =>
		async (session, held) => {
			let aborted: Promise<void> | undefined;
			session.subscribe(sessionEvent => {
				if (!aborted && event(sessionEvent)) aborted = session.abort();
			});
			await send(session, held);
			expect(aborted).toBeDefined();
			await aborted;
			await session.waitForIdle();
		};

	/** An abort (Esc) as the second failed turn's message ends (the first failed continuation's), before it settles. */
	const escAtFailedContinuationEnd = (): Drive => {
		let failed = 0;
		return escOn(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return false;
			if (event.message.stopReason !== "error") return false;
			failed++;
			return failed === 2;
		});
	};

	/** An abort (Esc) as an automatic retry waits out a rate limit, before it asks again. */
	const escAtRetryWait = (): Drive => async (session, held) => {
		const wait = sessions.schedulerWait;
		const advance = wait.getMockImplementation();
		if (!advance) throw new Error("Expected the harness to mock scheduler.wait");
		let aborted: Promise<void> | undefined;
		wait.mockImplementation((delayMs, options) => {
			if (!aborted && session.isRetrying) aborted = session.abort();
			return advance(delayMs, options);
		});
		await send(session, held);
		expect(aborted).toBeDefined();
		await aborted;
		await session.waitForIdle();
	};

	// Every way a run with a kept turn ends, during each continuation kind, with and without a retry saga open: the
	// next request a session reopened from the file sends equals the live one. The stream-stall and malformed-call
	// continuations run outside any saga, and a rate limit refusing their continuation opens one; the rate-limit
	// continuation runs inside its saga, and Gemini's empty answer is an empty-output error a retry takes.
	describe.each([
		{
			continuation: "a stream-stall continuation",
			saga: false,
			emptyStopSaga: false,
			primary: (steps: readonly MatrixStep[]) => anthropicMatrixPrimary(OVERLOADED_FRAME, steps),
		},
		{
			continuation: "a rate-limit continuation",
			saga: true,
			emptyStopSaga: false,
			primary: (steps: readonly MatrixStep[]) => anthropicMatrixPrimary(RATE_LIMIT_FRAME, steps),
		},
		{
			continuation: "a malformed-call continuation",
			saga: false,
			emptyStopSaga: true,
			primary: geminiMatrixPrimary,
		},
	])("the request after a reopen when a run with $continuation ends", kind => {
		it.each<{ end: string; steps: MatrixStep[]; saga: "kind" | "emptyStop" | "always"; drive: () => Drive }>([
			{ end: "on the continuation's success", steps: ["cut", "continued"], saga: "kind", drive: () => send },
			{ end: "on the error when every continuation failed", steps: ["cut"], saga: "kind", drive: () => send },
			{
				end: "on an Esc while the continuation streams",
				steps: ["cut", "held", "continued"],
				saga: "kind",
				drive: () => escWhileStreaming,
			},
			{
				end: "on an Esc as a failed continuation's message ends",
				steps: ["cut"],
				saga: "kind",
				drive: escAtFailedContinuationEnd,
			},
			{
				end: "at the empty-stop cap after the continuation",
				steps: ["cut", "empty"],
				saga: "emptyStop",
				drive: () => send,
			},
			{
				end: "when rate limits refuse the continuation until its attempts are spent",
				steps: ["cut", "rateLimited"],
				saga: "always",
				drive: () => send,
			},
			{
				end: "on an Esc while a retry waits out a rate limit",
				steps: ["cut", "rateLimited", "continued"],
				saga: "always",
				drive: escAtRetryWait,
			},
		])("$end", async ({ steps, saga, drive }) => {
			const setup = kind.primary(steps);
			sessions.answers = setup.answers;
			const sessionManager = sessions.createSessionManager();
			const session = await sessions.startSession(sessionManager, setup.options);
			let sagaOpened = false;
			session.subscribe(event => {
				if (event.type === "auto_retry_start") sagaOpened = true;
			});
			await drive()(session, setup.held);

			// The case is the end it names: the live context keeps the kept turn, and a saga opened only where one does.
			expect(modelConversation(session.agent.state.messages)).toContain(`assistant[text:${FIRST_TEXT}]`);
			expect(sagaOpened).toBe(saga === "always" || kind.saga || (saga === "emptyStop" && kind.emptyStopSaga));
			const reopened = await sessions.reopen(sessionManager);
			// A rate limit can leave the route cooling, which holds any request to it: what the next request holds is
			// compared, whenever it may go.
			session.modelRegistry.clearSuppressedSelectors();
			expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
				await nextRequest(session.model, session.agent.state.messages),
			);
		});
	});

	// A saga's end that no reply answered takes the turns kept right then, and `#continuedStamps` forgets them
	// before its first await: a read that threw there left them forgotten, so nothing marked them, the next
	// prompt wrote no mark, and a reopen sent the continuation without the half-answer it continued from. No
	// rebuild could report it either: an end with no answer settles no wait a `/shake` holds. The end keeps
	// exactly the turns it took, whatever fails in it. With the read let through (`failRead: false`) the same
	// Esc marks the turn; that row is the control.
	it.each([{ failRead: false }, { failRead: true }] as const)(
		"keeps the turns a saga's end took when the read of the stored branch throws (failRead: $failRead)",
		async ({ failRead }) => {
			const setup = anthropicMatrixPrimary(RATE_LIMIT_FRAME, ["cut", "rateLimited", "continued"]);
			sessions.answers = setup.answers;
			const sessionManager = sessions.createSessionManager();
			const session = await sessions.startSession(sessionManager, setup.options);
			const isHistoryLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
			const getBranchFromCut = sessionManager.getBranchFromCut.bind(sessionManager);
			let armed = false;
			let readThrew = 0;
			// The read of the stored branch takes in the entries before the newest cut first; a session whose
			// history cannot be read throws there, which is what the end meets while it prepares the marks.
			const loaded = vi
				.spyOn(sessionManager, "isHistoryLoaded")
				.mockImplementation(() => !armed && isHistoryLoaded());
			const branch = vi
				.spyOn(sessionManager, "getBranchFromCut")
				.mockImplementation((...args: Parameters<typeof getBranchFromCut>) => {
					if (!armed) return getBranchFromCut(...args);
					readThrew++;
					throw new Error("The stored branch of the kept turn's mark could not be read");
				});
			const wait = sessions.schedulerWait;
			const advance = wait.getMockImplementation();
			if (!advance) throw new Error("Expected the harness to mock scheduler.wait");
			let aborted: Promise<void> | undefined;
			wait.mockImplementation((delayMs, options) => {
				if (!aborted && session.isRetrying) {
					armed = failRead;
					aborted = session.abort();
				}
				return advance(delayMs, options);
			});
			try {
				await send(session, setup.held);
				expect(aborted).toBeDefined();
				await aborted;
				await session.waitForIdle();
			} finally {
				armed = false;
				wait.mockImplementation(advance);
				loaded.mockRestore();
				branch.mockRestore();
			}
			expect(readThrew > 0).toBe(failRead);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			expect(modelConversation(session.agent.state.messages)).toContain(keptTurn);

			// The turns that end took are still kept, so the next prompt writes the mark it could not.
			session.modelRegistry.clearSuppressedSelectors();
			sessions.answers = [{ stream: answer(FRESH_TEXT) }];
			await session.prompt("And then?");
			await session.waitForIdle();
			const reopened = await sessions.reopen(sessionManager);
			session.modelRegistry.clearSuppressedSelectors();
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
			expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
				await nextRequest(session.model, session.agent.state.messages),
			);
		},
	);

	// A saga that kept a turn ends without an answer (rate limits refuse each continuation until its attempts are
	// spent: the attempts are recorded superseded) and the session moves on before the run that saga belonged to
	// has published its end: input sent then or while the saga waited, a newer prompt that runs first, `/compact`,
	// `/clear`, `/new`, a switch to another session, a dispose. The kept turn and its reminder stay in the live
	// context the session held, and every later request sends them: the file must rebuild the request that context
	// sends next.
	describe("when the session moves on as a saga that kept a turn ends without an answer", () => {
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		/** The primary's turn is cut after its text by a rate limit, and rate limits refuse every continuation. */
		const refusedContinuations = (): PrimaryAnswer[] => [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: RATE_LIMIT_FRAME },
		];
		/** Runs `land` once, as the `auto_retry_end` that ends a saga with its attempts superseded is published. */
		const onSupersededEnd = (session: AgentSession, land: () => Promise<unknown>) => {
			let landed: Promise<unknown> | undefined;
			session.subscribe(event => {
				if (
					!landed &&
					event.type === "auto_retry_end" &&
					!event.success &&
					event.retryErrors?.some(update => update.retryRecovery.status === "superseded")
				) {
					landed = land();
				}
			});
			return () => landed;
		};
		/** The next request of `messages` and of the context `sessionManager` rebuilds, compared. */
		const expectSameNextRequest = async (
			session: AgentSession,
			sessionManager: SessionManager,
			messages: readonly AgentMessage[],
		) => {
			session.modelRegistry.clearSuppressedSelectors();
			expect(await nextRequest(session.model, sessionManager.buildSessionContext().messages)).toEqual(
				await nextRequest(session.model, messages),
			);
		};

		it.each(["followUp", "steer"] as const)(
			"sends after a reopen what the live session sends, when a %s is sent as the saga ends",
			async streamingBehavior => {
				sessions.answers = refusedContinuations();
				const sessionManager = sessions.createSessionManager();
				const session = await sessions.startSession(sessionManager);
				const landed = onSupersededEnd(session, () => {
					sessions.answers = [{ stream: answer(FRESH_TEXT) }];
					session.modelRegistry.clearSuppressedSelectors();
					return session.prompt("And then?", { streamingBehavior });
				});
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
				expect(landed()).toBeDefined();
				await landed();
				await session.waitForIdle();

				const live = modelConversation(session.agent.state.messages);
				expect(live).toContain(keptTurn);
				expect(live.at(-1)).toBe(`assistant[text:${FRESH_TEXT}]`);
				const reopened = await sessions.reopen(sessionManager);
				expect(continuedTurns(reopened)).toEqual([keptTurn]);
				await expectSameNextRequest(session, reopened, session.agent.state.messages);
			},
		);

		it.each([
			{ streamingBehavior: "followUp" as const, answered: true },
			// A steer joins the saga's next attempt, which a rate limit refuses too: no answer follows.
			{ streamingBehavior: "steer" as const, answered: false },
		])(
			"sends after a reopen what the live session sends, when a $streamingBehavior is sent while the saga waits",
			async ({ streamingBehavior, answered }) => {
				sessions.answers = refusedContinuations();
				const sessionManager = sessions.createSessionManager();
				const session = await sessions.startSession(sessionManager);
				const wait = sessions.schedulerWait;
				const advance = wait.getMockImplementation();
				if (!advance) throw new Error("Expected the harness to mock scheduler.wait");
				let sent: Promise<boolean> | undefined;
				wait.mockImplementation((delayMs, options) => {
					if (!sent && session.isRetrying) sent = session.prompt("And then?", { streamingBehavior });
					return advance(delayMs, options);
				});
				const ended = onSupersededEnd(session, async () => {
					sessions.answers = [{ stream: answer(FRESH_TEXT) }];
					session.modelRegistry.clearSuppressedSelectors();
				});
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
				expect(sent).toBeDefined();
				await sent;
				await session.waitForIdle();
				expect(ended()).toBeDefined();

				const live = modelConversation(session.agent.state.messages);
				expect(live).toContain(keptTurn);
				expect(
					sessions.requestMessages.some(messages =>
						messages.some(
							message => message.role === "user" && JSON.stringify(message.content).includes("And then?"),
						),
					),
				).toBe(true);
				expect(live.at(-1) === `assistant[text:${FRESH_TEXT}]`).toBe(answered);
				const reopened = await sessions.reopen(sessionManager);
				expect(continuedTurns(reopened)).toEqual([keptTurn]);
				await expectSameNextRequest(session, reopened, session.agent.state.messages);
			},
		);

		// The newer prompt forgets the kept turns before the older run's end is published, and its request sends
		// them: the new prompt's reset marks them as it forgets them ({@link TurnRecovery.resetForNewPrompt}).
		it("sends after a reopen what the live session sends, when a newer prompt runs before the saga's run ends", async () => {
			sessions.answers = refusedContinuations();
			const sessionManager = sessions.createSessionManager();
			const session = await sessions.startSession(sessionManager);
			const ended = onSupersededEnd(session, async () => {});
			await newerPromptBeforeRunEnd(session);

			expect(ended()).toBeDefined();
			expect(modelConversation(sessions.requestMessages.at(-1) ?? [])).toContain(keptTurn);
			const live = modelConversation(session.agent.state.messages);
			expect(live).toContain(keptTurn);
			expect(live.at(-1)).toBe(`assistant[text:${FRESH_TEXT}]`);
			const reopened = await sessions.reopen(sessionManager);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
			await expectSameNextRequest(session, reopened, session.agent.state.messages);
		});

		// `/compact` dispatched after the saga's end, before its run's end, waits for that run's end
		// ({@link compactBeforeRunEnd}), and then rebuilds the live context from the file.
		it("keeps the kept turn in the context /compact rebuilds when it is dispatched before the saga's run ends", async () => {
			const { sessionManager, session } = await compactableSession(refusedContinuations());
			const ended = onSupersededEnd(session, async () => {});
			await compactBeforeRunEnd(session);

			expect(ended()).toBeDefined();
			const live = modelConversation(session.agent.state.messages);
			expect(live).toContain(keptTurn);
			const reopened = await sessions.reopen(sessionManager);
			expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(live);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
			await expectSameNextRequest(session, reopened, session.agent.state.messages);
		});

		// `/shake` runs at any time, and one that strips an image rebuilds the live context from the file. The saga's run
		// has not ended: the shake marks the kept turn first, as a compaction does, so the rebuild keeps it.
		it("keeps the kept turn in the context /shake images rewrites as the saga ends, and sends it after a reopen", async () => {
			const { sessionManager, session } = await sessionWithImage(refusedContinuations());
			const landed = onSupersededEnd(session, () => session.shake("images"));
			await session.prompt("Answer in two parts");
			await session.waitForIdle();
			expect(landed()).toBeDefined();
			expect(await landed()).toMatchObject({ imagesDropped: 1 });

			// The live list keeps the failed continuation the saga ended on as a message. The next requests are equal.
			expect(modelConversation(session.agent.state.messages)).toContain(keptTurn);
			const reopened = await sessions.reopen(sessionManager);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
			await expectSameNextRequest(session, reopened, session.agent.state.messages);
		});

		it("keeps the kept turn in the context /compact rebuilds, and sends it after a reopen, when it lands as the saga ends", async () => {
			const { sessionManager, session } = await compactableSession(refusedContinuations());
			const landed = onSupersededEnd(session, () => session.compact());
			await session.prompt("Answer in two parts");
			await session.waitForIdle();
			expect(landed()).toBeDefined();
			await landed();
			await session.waitForIdle();

			const live = modelConversation(session.agent.state.messages);
			expect(live).toContain(keptTurn);
			const reopened = await sessions.reopen(sessionManager);
			expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(live);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
			await expectSameNextRequest(session, reopened, session.agent.state.messages);
		});

		// A prompt's run still streams as its saga ends, and `/clear` refuses while a response streams
		// ({@link AgentSession.resetSessionContext}).
		it("refuses /clear as the saga ends, and sends after a reopen what the live session sends", async () => {
			sessions.answers = refusedContinuations();
			const sessionManager = sessions.createSessionManager();
			const session = await sessions.startSession(sessionManager);
			const landed = onSupersededEnd(session, () => session.resetSessionContext());
			await session.prompt("Answer in two parts");
			await session.waitForIdle();
			expect(landed()).toBeDefined();
			expect(await landed()).toBeUndefined();

			expect(modelConversation(session.agent.state.messages)).toContain(keptTurn);
			const reopened = await sessions.reopen(sessionManager);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
			await expectSameNextRequest(session, reopened, session.agent.state.messages);
		});

		it.each(["/new", "a switch to another session", "a dispose"] as const)(
			"keeps in the file the session left the kept turn its live context held, when %s lands as the saga ends",
			async landing => {
				let target: string | undefined;
				if (landing === "a switch to another session") {
					const other = sessions.createSessionManager();
					other.appendMessage({ role: "user", content: "Another conversation", timestamp: 1 });
					await other.flush();
					target = other.getSessionFile();
					if (!target) throw new Error("Expected the other session to persist a file");
				}
				sessions.answers = refusedContinuations();
				const sessionManager = sessions.createSessionManager();
				const session = await sessions.startSession(sessionManager);
				let left: { file: string | undefined; messages: AgentMessage[] } | undefined;
				const landed = onSupersededEnd(session, () => {
					left = { file: sessionManager.getSessionFile(), messages: [...session.agent.state.messages] };
					if (landing === "/new") return session.newSession();
					if (landing === "a dispose") return session.dispose();
					return session.switchSession(target!);
				});
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
				expect(landed()).toBeDefined();
				await landed();
				await session.waitForIdle();

				if (!left?.file) throw new Error("Expected the session to persist a file before it moved on");
				expect(modelConversation(left.messages)).toContain(keptTurn);
				if (landing !== "a dispose") await sessionManager.flush();
				const reopened = await SessionManager.open(left.file, path.dirname(left.file), undefined, {
					suppressBreadcrumb: true,
				});
				try {
					expect(continuedTurns(reopened)).toEqual([keptTurn]);
					await expectSameNextRequest(session, reopened, left.messages);
				} finally {
					await reopened.close();
				}
			},
		);
	});

	// Cut streams until the continuation cap end a run with no saga open, and a newer prompt runs before that run's
	// end is published ({@link newerPromptBeforeRunEnd}). The newer prompt's request sends the kept turns and their
	// reminders: the file must mark them, as the run's end would have.
	it("marks the kept turns of a run with no saga open when a newer prompt runs before that run's end", async () => {
		sessions.answers = [{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME }];
		const sessionManager = sessions.createSessionManager();
		const session = await sessions.startSession(sessionManager);
		let sagaOpened = false;
		session.subscribe(event => {
			if (event.type === "auto_retry_start") sagaOpened = true;
		});
		await newerPromptBeforeRunEnd(session);

		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		expect(sagaOpened).toBe(false);
		expect(sessions.requests).toBe(5);
		expect(modelConversation(sessions.requestMessages.at(-1) ?? [])).toContain(keptTurn);
		const live = modelConversation(session.agent.state.messages);
		expect(live.at(-1)).toBe(`assistant[text:${FRESH_TEXT}]`);
		const reopened = await sessions.reopen(sessionManager);
		expect(continuedTurns(reopened)).toEqual([keptTurn, keptTurn, keptTurn]);
		session.modelRegistry.clearSuppressedSelectors();
		expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);
	});

	// Cut streams until the continuation cap end a run with no saga open, and `/compact` is dispatched before that
	// run's end is published: it waits for that run's end ({@link compactBeforeRunEnd}), and then rebuilds the live
	// context from the file.
	it("keeps the kept turns of a run with no saga open in the context /compact rebuilds when it is dispatched before that run's end", async () => {
		const { sessionManager, session } = await compactableSession([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
		]);
		await compactBeforeRunEnd(session);

		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		const live = modelConversation(session.agent.state.messages);
		expect(live).toContain(keptTurn);
		const reopened = await sessions.reopen(sessionManager);
		expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(live);
		expect(continuedTurns(reopened)).toEqual([keptTurn, keptTurn, keptTurn]);
		session.modelRegistry.clearSuppressedSelectors();
		expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);
	});

	// The compaction commits its entry only after the marks of the kept turns are written, and that write can fail.
	// The failure reaches the compaction now, where the promise of the write had swallowed it: it throws before the
	// entry is appended, so the overflow this one recovers from is not recovered, the run reports the write's error,
	// and the conversation the session holds is the one it had, with the first half of the answer in it. Before,
	// the compaction committed over a file that did not mark the turn, and the context it rebuilt lost that half.
	// The turn stays kept for a later mark, which the row of the refused write before this one reads.
	it.each([{ fail: false }, { fail: true }] as const)(
		"fails an overflow compaction when the mark of a kept turn is not written (fail: $fail)",
		async ({ fail }) => {
			const overflow = `event: error\ndata: ${JSON.stringify({
				type: "error",
				error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" },
			})}\n\n`;
			const { sessionManager, session } = await compactableSession(
				[
					{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
					{ stream: overflow },
					{ stream: answer(FRESH_TEXT) },
				],
				{ "compaction.enabled": true, "compaction.autoContinue": true, "contextPromotion.enabled": false },
			);
			const wait = sessions.schedulerWait.getMockImplementation();
			sessions.schedulerWait.mockImplementation(async (delayMs, options) => {
				const queued = Promise.withResolvers<void>();
				setImmediate(queued.resolve);
				await queued.promise;
				return wait?.(delayMs, options);
			});
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			// The compaction marks the kept turn before it appends its entry, which is the first write of that mark:
			// the run's end comes after it.
			let rejected = 0;
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (fail && batch.some(patch => patch.message?.continued)) {
					rejected++;
					throw new Error("The transcript could not be written");
				}
				return patchEntries(batch);
			});
			let compacted = false;
			session.subscribe(event => {
				if (event.type === "auto_compaction_end" && event.result !== undefined) compacted = true;
			});
			try {
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
			} finally {
				patches.mockRestore();
			}
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			// The compaction committed and its continuation ran, or it failed and neither did.
			expect({ compacted, rejected: rejected > 0 }).toEqual({ compacted: !fail, rejected: fail });
			// The conversation the session holds is the one it had, with the first half of the answer in it.
			expect(modelConversation(session.agent.state.messages)).toContain(keptTurn);
		},
	);

	// `/shake` runs at any time: one that strips an image before the end of a run with no saga open rebuilds the live
	// context from the file before that run's end ({@link beforeRunEnd}). It marks the kept turns first, as a compaction
	// does, and the rebuild keeps the turn the run failed on last as its own message, where the run's end looks for it
	// (a rebuild once carried that turn on the message before it, and the run's end then recorded it dropped).
	it("keeps the kept turns of a run with no saga open in the context /shake images rewrites before that run's end", async () => {
		const { sessionManager, session } = await sessionWithImage([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
		]);
		let shaken: unknown;
		await beforeRunEnd(session, async () => {
			shaken = await session.shake("images");
		});
		expect(shaken).toMatchObject({ imagesDropped: 1 });

		// The live list keeps the turn the cap ended on as a message, as with no shake. The next requests are equal.
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		expect(modelConversation(session.agent.state.messages)).toContain(keptTurn);
		const reopened = await sessions.reopen(sessionManager);
		expect(continuedTurns(reopened)).toEqual([keptTurn, keptTurn, keptTurn]);
		session.modelRegistry.clearSuppressedSelectors();
		expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);
	});

	// A run that ends with no saga open marks its kept turns there, and that write can be refused too. The turns
	// stay kept for the next mark, so a later prompt the store accepts writes every one of them. The
	// no-refusal row beside it is the control.
	it.each([{ refuse: false }, { refuse: true }] as const)(
		"writes at the next prompt the run-end marks a refused write left (refuse: $refuse)",
		async ({ refuse }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
			]);
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			let attempted = 0;
			let rejected = 0;
			let armed = false;
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (!batch.some(patch => patch.message?.continued)) return patchEntries(batch);
				attempted++;
				if (armed && refuse && rejected === 0) {
					rejected++;
					throw new Error("The run-end mark write was refused");
				}
				return patchEntries(batch);
			});
			try {
				await beforeRunEnd(session, async () => {
					expect(attempted).toBe(0);
					armed = true;
				});
				expect(attempted).toBeGreaterThan(0);
				expect(rejected).toBe(refuse ? 1 : 0);
				armed = false;
				sessions.answers = [{ stream: answer(FRESH_TEXT) }];
				session.modelRegistry.clearSuppressedSelectors();
				await session.prompt("And then?");
				await session.waitForIdle();
			} finally {
				patches.mockRestore();
			}
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const reopened = await sessions.reopen(sessionManager);
			expect(continuedTurns(reopened)).toEqual([keptTurn, keptTurn, keptTurn]);
			expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
				await nextRequest(session.model, session.agent.state.messages),
			);
		},
	);

	// The context `/shake images` rebuilds before the end of a run with no saga open is the one a reopen of the file
	// rebuilds right then: the turn the run failed on last is its own message in both, and both requests send it.
	it("rebuilds the context a reopen rebuilds, with the turn the run failed on last, when /shake images lands before that run's end", async () => {
		const { sessionManager, session } = await sessionWithImage([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
		]);
		let shaken: unknown;
		await beforeRunEnd(session, async () => {
			shaken = await session.shake("images");
			await expectShakenContextReopens(session, sessionManager);
		});
		expect(shaken).toMatchObject({ imagesDropped: 1 });
	});

	// A retry whose continuation answered moves the turns it continued from onto the answered retry, and their
	// `continued` marks go out when that retry's end publishes. `/shake` runs at any time, so it can rebuild the live
	// context from the file in between: the rebuild marks those turns too, and the conversation still holds the first
	// half of the answer and its reminder. Without the shake (the control row) the same run keeps them anyway.
	it.each([{ shake: false }, { shake: true }] as const)(
		"keeps the whole answer of a retry whose end has not published its marks when /shake images lands first (shake: $shake)",
		async ({ shake }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
				{ stream: CONTINUED_ANSWER },
			]);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const continuation = `assistant[text:${CONTINUED_TEXT}]`;
			const publish = TurnRecovery.prototype.publishAnsweredRetry;
			let intercepted = 0;
			let shaken: unknown;
			let rewrite: Promise<void> | undefined;
			// The shake lands inside the publication of the answered retry, before it marks anything.
			const held = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(async function (
				this: TurnRecovery,
				message?: AssistantMessage,
			) {
				if (message?.stopReason === "stop" && conversation([message])[0] === continuation && !intercepted) {
					intercepted++;
					if (shake) {
						rewrite = session.shake("images").then(result => {
							shaken = result;
						});
					}
				}
				await rewrite;
				return publish.call(this, message);
			});
			try {
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
			} finally {
				held.mockRestore();
			}
			expect(intercepted).toBe(1);
			expect(sessions.requests).toBe(2);
			if (shake) expect(shaken).toMatchObject({ imagesDropped: 1 });

			// The continuation went out from the kept turn, and both the live list and a reopen hold the whole answer.
			expect(modelConversation(sessions.requestMessages.at(-1) ?? [])).toContain(keptTurn);
			const reopened = await sessions.reopen(sessionManager);
			expect({
				live: modelConversation(session.agent.state.messages).filter(part => part !== "user"),
				reopened: modelConversation(reopened.buildSessionContext().messages).filter(part => part !== "user"),
				continued: continuedTurns(reopened),
			}).toEqual({
				live: [keptTurn, expect.stringMatching(/^developer:/), continuation],
				reopened: [keptTurn, expect.stringMatching(/^developer:/), continuation],
				continued: [keptTurn],
			});
		},
	);

	// The other way round: the publication of the answered retry takes its kept turns first, and `/shake` finishes
	// its rewrite while that end is still writing their marks. The mark of a turn is written once, whichever lands
	// first, so the file holds one `entry_patch` for it: a second patch for the same entry is a write the rebuild
	// added to one already running. Without the shake (the control row) the same run writes that one mark.
	it.each([{ shake: false }, { shake: true }] as const)(
		"writes one continued mark when /shake images finishes its rewrite while the retry's end writes it (shake: $shake)",
		async ({ shake }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
				{ stream: CONTINUED_ANSWER },
			]);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const continuation = `assistant[text:${CONTINUED_TEXT}]`;
			const publish = TurnRecovery.prototype.publishAnsweredRetry;
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
			const rewritten = Promise.withResolvers<void>();
			const finishRewrite = Promise.withResolvers<void>();
			const marked: string[] = [];
			let intercepted = false;
			let samePublication = false;
			let holdRewrite = false;
			let shaken: unknown;
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				marked.push(...batch.filter(patch => patch.message?.continued).map(patch => patch.entryId));
				return patchEntries(batch);
			});
			// The shake's rewrite is done, and its rebuild waits here: the publication marks the turns meanwhile.
			const rewrites = vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
				await rewriteEntries();
				if (!holdRewrite) return;
				rewritten.resolve();
				await finishRewrite.promise;
			});
			const held = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(async function (
				this: TurnRecovery,
				message?: AssistantMessage,
			) {
				if (intercepted || !message || conversation([message])[0] !== continuation)
					return publish.call(this, message);
				intercepted = true;
				let shaking: Promise<unknown> | undefined;
				if (shake) {
					holdRewrite = true;
					shaking = session.shake("images").then(result => {
						shaken = result;
					});
					await Promise.race([
						rewritten.promise,
						shaking.then(() => {
							throw new Error("The shake finished without reaching its rewrite");
						}),
					]);
				}
				const publication = publish.call(this, message);
				samePublication = publication === publish.call(this, message);
				finishRewrite.resolve();
				await shaking;
				return publication;
			});
			try {
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
			} finally {
				finishRewrite.resolve();
				held.mockRestore();
				rewrites.mockRestore();
				patches.mockRestore();
			}
			expect(intercepted).toBe(true);
			expect(samePublication).toBe(true);
			if (shake) expect(shaken).toMatchObject({ imagesDropped: 1 });

			// The whole answer is there, live and on a reopen, and the kept turn carries one mark.
			const reopened = await sessions.reopen(sessionManager);
			expect(modelConversation(session.agent.state.messages)).toEqual(
				expect.arrayContaining([keptTurn, continuation]),
			);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
			const keptEntry = reopened
				.getBranch()
				.find(
					entry =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						conversation([entry.message])[0] === keptTurn,
				);
			const keptId = keptEntry?.id;
			if (!keptId) throw new Error("The reopened session has no entry for the kept turn");
			expect(marked).toEqual([keptId]);
			// The transcript's own records, not the calls: one `entry_patch` carries that mark.
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("The session of a completed retry has no file");
			interface PatchRecord {
				type?: string;
				customType?: string;
				data?: { patches?: { entryId?: string; message?: { continued?: boolean } }[] };
			}
			const written = (await Bun.file(file).text())
				.trimEnd()
				.split("\n")
				.map(line => JSON.parse(line) as PatchRecord)
				.filter(record => record.type === "custom" && record.customType === "entry_patch")
				.flatMap(record => record.data?.patches ?? [])
				.filter(patch => patch.entryId === keptId && patch.message?.continued === true)
				.map(patch => patch.entryId);
			expect(written).toEqual(marked);
		},
	);

	// That write can fail: a full disk, an unwritable transcript. A context rebuilt from a file that does not
	// mark the turn holds the second half of the answer alone, so the rebuild is left undone, the turn stays
	// kept for the next mark, and the shake's result says the mark was not written. The next prompt marks it, and
	// the conversation a reopen reads is then the live one. With the write let through (`fail: false`) the same
	// run rebuilds and marks once; that row is the control.
	it.each([{ fail: false }, { fail: true }] as const)(
		"keeps the whole answer when the mark a /shake images rebuild waits for is not written (fail: $fail)",
		async ({ fail }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
				{ stream: CONTINUED_ANSWER },
			]);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const continuation = `assistant[text:${CONTINUED_TEXT}]`;
			const publish = TurnRecovery.prototype.publishAnsweredRetry;
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
			const rewritten = Promise.withResolvers<void>();
			const finishRewrite = Promise.withResolvers<void>();
			let intercepted = false;
			let rejected = 0;
			let holdRewrite = false;
			let shaken: ShakeResult | undefined;
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (fail && rejected === 0 && batch.some(patch => patch.message?.continued)) {
					rejected++;
					throw new Error("The transcript could not be written");
				}
				return patchEntries(batch);
			});
			const rewrites = vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
				await rewriteEntries();
				if (!holdRewrite) return;
				rewritten.resolve();
				await finishRewrite.promise;
			});
			const held = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(async function (
				this: TurnRecovery,
				message?: AssistantMessage,
			) {
				if (intercepted || !message || conversation([message])[0] !== continuation)
					return publish.call(this, message);
				intercepted = true;
				holdRewrite = true;
				const shaking = session.shake("images").then(result => {
					shaken = result;
				});
				await Promise.race([
					rewritten.promise,
					shaking.then(() => {
						throw new Error("The shake finished without reaching its rewrite");
					}),
				]);
				const publication = publish.call(this, message);
				finishRewrite.resolve();
				await shaking;
				return publication;
			});
			try {
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
			} finally {
				finishRewrite.resolve();
				held.mockRestore();
				rewrites.mockRestore();
				patches.mockRestore();
			}
			expect(intercepted).toBe(true);
			expect(rejected).toBe(fail ? 1 : 0);
			// The shake rewrote the bodies either way, and says whether the mark it waited for was written.
			expect(shaken).toMatchObject({ imagesDropped: 1 });
			expect(shaken?.keptTurnMarksUnwritten ?? false).toBe(fail);
			expect(modelConversation(session.agent.state.messages)).toEqual(
				expect.arrayContaining([keptTurn, continuation]),
			);

			// The next prompt marks the turn the failed write left kept, so the file holds what the live list does.
			sessions.answers = [{ stream: answer(FRESH_TEXT) }];
			await session.prompt("And then?");
			await session.waitForIdle();
			const reopened = await sessions.reopen(sessionManager);
			const live = modelConversation(session.agent.state.messages).filter(part => part !== "user");
			expect(live).toEqual(expect.arrayContaining([keptTurn, continuation]));
			expect(modelConversation(reopened.buildSessionContext().messages).filter(part => part !== "user")).toEqual(
				live,
			);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
		},
	);

	// The end of an answered retry reads the stored branch before its first await, which throws where the session's
	// records are partial. The marks it promised before that read are settled with the failure, so a `/shake images`
	// rebuild waiting for them is not left waiting. Nothing was written and nothing was refused, so the shake says
	// the marks could not be read rather than that a mark was not written, and the turns stay kept: the next prompt
	// writes them. Without the error (`failRead: false`) the same run settles the wait with the write; that row is
	// the control.
	it.each([{ failRead: false }, { failRead: true }] as const)(
		"settles the wait for a retry's marks when the first read of the stored branch throws (failRead: $failRead)",
		async ({ failRead }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
				{ stream: CONTINUED_ANSWER },
			]);
			const continuation = `assistant[text:${CONTINUED_TEXT}]`;
			const publish = TurnRecovery.prototype.publishAnsweredRetry;
			const isHistoryLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
			const readReducer = sessionManager.readReducer.bind(sessionManager);
			const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			const rewritten = Promise.withResolvers<void>();
			const finishRewrite = Promise.withResolvers<void>();
			let intercepted = false;
			let armed = false;
			let readThrew = false;
			let holdRewrite = false;
			let publishThrew: unknown;
			let settled: string | undefined;
			let refusedWrites = 0;
			let shaken: ShakeResult | undefined;
			const retryNotices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "retry") retryNotices.push(event.message);
			});
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				try {
					return await patchEntries(batch);
				} catch (error) {
					refusedWrites++;
					throw error;
				}
			});
			// A session read from its newest compaction on reads its last message through the reducer, which throws
			// where the records it folds are partial.
			const loaded = vi
				.spyOn(sessionManager, "isHistoryLoaded")
				.mockImplementation(() => (armed ? false : isHistoryLoaded()));
			const reducer = vi
				.spyOn(sessionManager, "readReducer")
				.mockImplementation((...args: Parameters<typeof readReducer>) => {
					if (!armed) return readReducer(...args);
					armed = false;
					readThrew = true;
					throw new Error(STORED_BRANCH_UNREAD);
				});
			const rewrites = vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
				await rewriteEntries();
				if (!holdRewrite) return;
				rewritten.resolve();
				await finishRewrite.promise;
			});
			const held = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(async function (
				this: TurnRecovery,
				message?: AssistantMessage,
			) {
				if (intercepted || !message || conversation([message])[0] !== continuation)
					return publish.call(this, message);
				intercepted = true;
				holdRewrite = true;
				const shaking = session.shake("images").then(
					result => {
						shaken = result;
						return "settled";
					},
					() => "failed",
				);
				await Promise.race([shaking, rewritten.promise]);
				armed = failRead;
				try {
					await publish.call(this, message);
				} catch (error) {
					publishThrew = error;
				}
				armed = false;
				finishRewrite.resolve();
				// Deliberate wall clock: a wait nothing settles differs from a slow one only against it, and no
				// fake clock drives a promise the product never settles. The wait here is microseconds when it ends.
				settled = await Promise.race([shaking, Bun.sleep(2_000).then(() => "pending")]);
			});
			try {
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
			} finally {
				finishRewrite.resolve();
				held.mockRestore();
				rewrites.mockRestore();
				reducer.mockRestore();
				loaded.mockRestore();
				patches.mockRestore();
			}
			expect(intercepted).toBe(true);
			expect(readThrew).toBe(failRead);
			// The caller's route goes on, and the user is told of the read that threw.
			expect(publishThrew).toBeUndefined();
			expect(retryNotices.some(notice => notice.includes(STORED_BRANCH_UNREAD))).toBe(failRead);
			expect(settled).not.toBe("pending");
			// No write was refused: a read that threw before any write is reported as that, not as a mark the
			// session failed to write, and the user is told the two apart.
			expect(refusedWrites).toBe(0);
			expect(shaken).toMatchObject({ imagesDropped: 1 });
			expect(shaken?.keptTurnMarksUnwritten ?? false).toBe(false);
			expect(formatShakeSummary({ ...shaken!, mode: "images" })).not.toContain("was not written");

			// The marks the throw left unwritten are written by the next prompt, so the file holds the whole
			// answer the live list does.
			sessions.answers = [{ stream: answer(FRESH_TEXT) }];
			await session.prompt("And then?");
			await session.waitForIdle();
			const reopened = await sessions.reopen(sessionManager);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const live = modelConversation(session.agent.state.messages).filter(part => part !== "user");
			expect(live).toEqual(expect.arrayContaining([keptTurn, continuation]));
			expect(modelConversation(reopened.buildSessionContext().messages).filter(part => part !== "user")).toEqual(
				live,
			);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
		},
	);

	// A store can refuse the write without rejecting the call: the session latches the failure, keeps the entry
	// in memory and resolves. A mark read as written from a resolved call is a mark the file does not hold, so
	// the write is read from the failure the store latched, and a refused one reports and keeps its turns like
	// a rejected one. With the file writable (`fail: false`) the same run writes the mark; that row is the
	// control, and each row reads the file itself for the mark before it asserts.
	it.each([{ fail: false }, { fail: true }] as const)(
		"reports the mark a full disk refused, and writes it at the next prompt (fail: $fail)",
		async ({ fail }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
				{ stream: CONTINUED_ANSWER },
			]);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const continuation = `assistant[text:${CONTINUED_TEXT}]`;
			const publish = TurnRecovery.prototype.publishAnsweredRetry;
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
			const rewritten = Promise.withResolvers<void>();
			const finishRewrite = Promise.withResolvers<void>();
			let intercepted = false;
			let rejected = 0;
			let holdRewrite = false;
			let shaken: ShakeResult | undefined;
			const file = sessionManager.getSessionFile();
			expect(file).toBeTruthy();
			const disk = installFullDisk(candidate => candidate === file, false);
			let latched: string | undefined;
			let markInFile = false;
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (!batch.some(patch => patch.message?.continued)) return patchEntries(batch);
				rejected++;
				disk.full = fail;
				await patchEntries(batch);
				disk.full = false;
				latched = sessionManager.getPersistenceFailure()?.message;
				markInFile = (await Bun.file(file!).text()).includes('"continued":true');
			});
			const rewrites = vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
				await rewriteEntries();
				if (!holdRewrite) return;
				rewritten.resolve();
				await finishRewrite.promise;
			});
			const held = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(async function (
				this: TurnRecovery,
				message?: AssistantMessage,
			) {
				if (intercepted || !message || conversation([message])[0] !== continuation)
					return publish.call(this, message);
				intercepted = true;
				holdRewrite = true;
				const shaking = session.shake("images").then(result => {
					shaken = result;
				});
				await Promise.race([
					rewritten.promise,
					shaking.then(() => {
						throw new Error("The shake finished without reaching its rewrite");
					}),
				]);
				const publication = publish.call(this, message);
				finishRewrite.resolve();
				await shaking;
				return publication;
			});
			try {
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
			} finally {
				finishRewrite.resolve();
				held.mockRestore();
				rewrites.mockRestore();
				patches.mockRestore();
				disk.full = false;
			}
			expect(intercepted).toBe(true);
			expect(rejected).toBeGreaterThan(0);
			// The store refused the write, latched the failure and left the mark out of the file.
			expect(disk.refused > 0).toBe(fail);
			expect(latched?.includes("ENOSPC") ?? false).toBe(fail);
			expect(markInFile).toBe(!fail);
			expect(shaken).toMatchObject({ imagesDropped: 1 });
			expect(shaken?.keptTurnMarksUnwritten ?? false).toBe(fail);
			expect(modelConversation(session.agent.state.messages)).toEqual(
				expect.arrayContaining([keptTurn, continuation]),
			);

			// The next prompt marks the turn the refused write left kept, so the file holds what the live list does.
			sessions.answers = [{ stream: answer(FRESH_TEXT) }];
			await session.prompt("And then?");
			await session.waitForIdle();
			const reopened = await sessions.reopen(sessionManager);
			const live = modelConversation(session.agent.state.messages).filter(part => part !== "user");
			expect(live).toEqual(expect.arrayContaining([keptTurn, continuation]));
			expect(modelConversation(reopened.buildSessionContext().messages).filter(part => part !== "user")).toEqual(
				live,
			);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
		},
	);

	// A failure the session has latched says nothing about the write after it: an indeterminate one stays
	// latched over every refusal that follows, which the session does on purpose, so the error read when a
	// mark's write is over is the object that was already there. Read by identity, such a refusal passes for
	// a write that landed: the turns are forgotten, no later mark writes them, and a rebuild runs on a file
	// that holds half an answer. The store below keeps one failure over the write and counts a failure for
	// it, as a refusing store does. The row runs twice; with the write let through it is the control.
	it.each([{ refused: false }, { refused: true }] as const)(
		"reads a mark's write from the failures counted for it, not the failure latched (refused: $refused)",
		async ({ refused }) => {
			const model = getBundledModel(PROVIDER, PRIMARY);
			if (!model) throw new Error(`Expected bundled ${PROVIDER}/${PRIMARY}`);
			const sessionManager = SessionManager.inMemory(sessions.tempDir.path());
			const prompt: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: "Answer in two parts" }],
				timestamp: 1,
			};
			const turn: AssistantMessage & { runId: string } = {
				role: "assistant",
				content: [{ type: "text", text: FIRST_TEXT }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				errorMessage: "Anthropic stream stalled while waiting for the next event",
				errorId: AIError.create(AIError.Flag.Transient),
				runId: "a-run-of-this-session",
				timestamp: 2,
			};
			const messages: AgentMessage[] = [prompt, turn];
			const host = {
				agent: { state: { messages }, appendMessage: (message: AgentMessage) => messages.push(message) },
				sessionManager,
				settings: Settings.isolated(),
				model: () => model,
				textOutputCommitted: () => true,
				stopEnded: () => false,
				activeRunGeneration: () => 0,
				isDisposed: () => false,
				streamingEditAbortTriggered: () => false,
				promptGeneration: () => 0,
				scheduleAgentContinue: () => {},
				waitForSessionMessagePersistence: () => Promise.resolve(),
				persistedAssistantEntryId: () => undefined,
			} as unknown as TurnRecoveryHost;
			// The store this session writes to: one failure stays latched over the write, and a write it
			// refuses counts one more failure for the session file, which is the only difference between them.
			const latched = new SessionPersistenceIndeterminateError(
				fsError("ENOSPC", "ENOSPC: no space left on device, write"),
				[new Error("The session file could not be read back after the refused write")],
			);
			let failures = 1;
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			const store = sessionManager as unknown as {
				patchEntries: SessionManager["patchEntries"];
				getPersistenceFailure: () => Error;
				getPersistenceFailureCount: () => number;
			};
			let writes = 0;
			store.getPersistenceFailure = () => latched;
			store.getPersistenceFailureCount = () => failures;
			store.patchEntries = async batch => {
				writes++;
				// A store that refuses the write latches its failure and resolves the call: nothing is set.
				if (refused) failures++;
				else await patchEntries(batch);
			};
			sessionManager.appendMessage(prompt);
			sessionManager.appendMessage(turn);
			const recovery = new TurnRecovery(
				host,
				{ deferFallbackChainValidation: true },
				host.sessionManager as SessionManager,
			);
			expect(recovery.handleCommittedTextStreamStall(turn)).toBe(true);
			const marked = await recovery
				.markKeptTurns()
				?.then(() => "written" as const)
				.catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
			expect(writes).toBe(1);
			// The refused write is reported, by the count of failures and never by the error that was latched
			// before it, which is the same object either way.
			expect(sessionManager.getPersistenceFailure()).toBe(latched);
			expect(marked).toBe(refused ? `The marks of the kept turns were not written: ${latched.message}` : "written");
			expect(continuedTurns(sessionManager)).toEqual(refused ? [] : [`assistant[text:${FIRST_TEXT}]`]);
		},
	);

	// The store of the row above is the test's own. A session latches a failure of its own as indeterminate
	// when a repair of its file cannot be verified, and that failure reaches no caller of a write: the repair
	// throws it, and the write whose refusal started the repair resolved before it. A mark written while such
	// a repair runs is a mark the file may not hold, so the session counts a latched failure as it counts a
	// refused write and the mark reads as refused. With the file writable the same repair counts nothing and
	// the mark reads as written; that row is the control. Both arms drive a real store: no count is replaced.
	it.each([{ fail: false }, { fail: true }] as const)(
		"reports a mark written while a repair of the session file latched its failure (fail: $fail)",
		async ({ fail }) => {
			const model = getBundledModel(PROVIDER, PRIMARY);
			if (!model) throw new Error(`Expected bundled ${PROVIDER}/${PRIMARY}`);
			const sessionManager = sessions.createSessionManager();
			const prompt: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: "Answer in two parts" }],
				timestamp: 1,
			};
			const turn: AssistantMessage & { runId: string } = {
				role: "assistant",
				content: [{ type: "text", text: FIRST_TEXT }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				errorMessage: "Anthropic stream stalled while waiting for the next event",
				errorId: AIError.create(AIError.Flag.Transient),
				runId: "a-run-of-this-session",
				timestamp: 2,
			};
			const messages: AgentMessage[] = [prompt, turn];
			const host = {
				agent: { state: { messages }, appendMessage: (message: AgentMessage) => messages.push(message) },
				sessionManager,
				settings: Settings.isolated(),
				model: () => model,
				textOutputCommitted: () => true,
				stopEnded: () => false,
				activeRunGeneration: () => 0,
				isDisposed: () => false,
				streamingEditAbortTriggered: () => false,
				promptGeneration: () => 0,
				scheduleAgentContinue: () => {},
				waitForSessionMessagePersistence: () => Promise.resolve(),
				persistedAssistantEntryId: () => undefined,
			} as unknown as TurnRecoveryHost;
			sessionManager.appendMessage(prompt);
			sessionManager.appendMessage(turn);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("The session of the kept turn has no file");
			const disk = installFullDisk(candidate => candidate === file, false);
			const recovery = new TurnRecovery(
				host,
				{ deferFallbackChainValidation: true },
				host.sessionManager as SessionManager,
			);
			// The turn is kept while the file still takes writes, and the reminder a kept turn is given is
			// written after that call returns: the file takes it before anything below is refused.
			expect(recovery.handleCommittedTextStreamStall(turn)).toBe(true);
			for (let waited = 0; waited < 200 && disk.attempts.length === 0; waited++) await Bun.sleep(10);
			await Bun.sleep(50);
			expect(disk.attempts.length).toBeGreaterThan(0);
			expect(sessionManager.getPersistenceFailureCount()).toBe(0);
			// A repair rewrites the file from the journal, so the journal must be ahead of it, which one
			// refused entry leaves it. A write let through appends what the file is missing, so the file stays
			// refused from here until the repair of the arm that runs one is over.
			disk.full = true;
			sessionManager.appendCustomEntry("an entry of this row the full disk refuses");
			for (let waited = 0; waited < 200 && sessionManager.getPersistenceFailureCount() === 0; waited++) {
				await Bun.sleep(10);
			}
			expect(disk.refused).toBeGreaterThan(0);
			expect(sessionManager.getPersistenceFailureCount()).toBeGreaterThan(0);
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			let repairFailure: unknown;
			let repairs = 0;
			let countedForTheRepair = 0;
			// The repair runs inside the mark's own write, which is where a session repairs a file it could not
			// account for: the write that follows it lands, and only the latch moved the count.
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (repairs === 0) {
					repairs++;
					disk.full = fail;
					const counted = sessionManager.getPersistenceFailureCount();
					repairFailure = await sessionManager
						.recoverPersistenceFromCurrentState()
						.then(() => "the repair wrote the file")
						.catch((error: unknown) => error);
					countedForTheRepair = sessionManager.getPersistenceFailureCount() - counted;
					disk.full = false;
				}
				await patchEntries(batch);
			});
			const marked = await recovery
				.markKeptTurns()
				?.then(() => "written" as const)
				.catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
			patches.mockRestore();
			disk.full = false;
			// Nothing of this row writes after it: a write left in flight lands in the row after it.
			await Bun.sleep(50);
			expect(repairs).toBe(1);
			// The repair threw its own failure to its own caller, and the session counted it there.
			expect(
				repairFailure instanceof SessionPersistenceIndeterminateError
					? "the repair latched a failure it could not settle"
					: repairFailure instanceof Error
						? repairFailure.message
						: String(repairFailure),
			).toBe(fail ? "the repair latched a failure it could not settle" : "the repair wrote the file");
			// The count the mark reads moves for what the repair latched, and for nothing else of its own.
			expect(countedForTheRepair).toBe(fail ? 1 : 0);
			const latched = sessionManager.getPersistenceFailure();
			expect(marked).toBe(fail ? `The marks of the kept turns were not written: ${latched?.message}` : "written");
			// The mark's own write landed either way. A mark reported refused keeps its turn for the next one,
			// which writes the same `continued` again rather than a second mark.
			expect(continuedTurns(sessionManager)).toEqual([`assistant[text:${FIRST_TEXT}]`]);
			expect((await Bun.file(file).text()).includes('"continued":true')).toBe(true);
		},
	);

	// The row above with an indeterminate failure latched before the mark: a first repair, run while the file
	// still refuses writes, latches one. A second repair inside the mark's own write latches again, and that
	// latch is the mark's: a session that counted a latch only while none was latched yet would leave the
	// count where it was and read the mark as written. With the file writable for the second repair, it
	// counts nothing and the mark reads as written; that row is the control.
	it.each([{ fail: false }, { fail: true }] as const)(
		"reports a mark written while a second repair latched over a failure latched before (fail: $fail)",
		async ({ fail }) => {
			const model = getBundledModel(PROVIDER, PRIMARY);
			if (!model) throw new Error(`Expected bundled ${PROVIDER}/${PRIMARY}`);
			const sessionManager = sessions.createSessionManager();
			const prompt: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: "Answer in two parts" }],
				timestamp: 1,
			};
			const turn: AssistantMessage & { runId: string } = {
				role: "assistant",
				content: [{ type: "text", text: FIRST_TEXT }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				errorMessage: "Anthropic stream stalled while waiting for the next event",
				errorId: AIError.create(AIError.Flag.Transient),
				runId: "a-run-of-this-session",
				timestamp: 2,
			};
			const messages: AgentMessage[] = [prompt, turn];
			const host = {
				agent: { state: { messages }, appendMessage: (message: AgentMessage) => messages.push(message) },
				sessionManager,
				settings: Settings.isolated(),
				model: () => model,
				textOutputCommitted: () => true,
				stopEnded: () => false,
				activeRunGeneration: () => 0,
				isDisposed: () => false,
				streamingEditAbortTriggered: () => false,
				promptGeneration: () => 0,
				scheduleAgentContinue: () => {},
				waitForSessionMessagePersistence: () => Promise.resolve(),
				persistedAssistantEntryId: () => undefined,
			} as unknown as TurnRecoveryHost;
			sessionManager.appendMessage(prompt);
			sessionManager.appendMessage(turn);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("The session of the kept turn has no file");
			const disk = installFullDisk(candidate => candidate === file, false);
			const recovery = new TurnRecovery(
				host,
				{ deferFallbackChainValidation: true },
				host.sessionManager as SessionManager,
			);
			// The turn is kept while the file still takes writes, and the reminder a kept turn is given is
			// written after that call returns: the file takes it before anything below is refused.
			expect(recovery.handleCommittedTextStreamStall(turn)).toBe(true);
			for (let waited = 0; waited < 200 && disk.attempts.length === 0; waited++) await Bun.sleep(10);
			await Bun.sleep(50);
			expect(disk.attempts.length).toBeGreaterThan(0);
			expect(sessionManager.getPersistenceFailureCount()).toBe(0);
			// A repair rewrites the file from the journal, so the journal must be ahead of it, which one
			// refused entry leaves it. A write let through appends what the file is missing, so the file stays
			// refused from here until the repair of the arm that runs one is over.
			disk.full = true;
			sessionManager.appendCustomEntry("an entry of this row the full disk refuses");
			for (let waited = 0; waited < 200 && sessionManager.getPersistenceFailureCount() === 0; waited++) {
				await Bun.sleep(10);
			}
			expect(disk.refused).toBeGreaterThan(0);
			expect(sessionManager.getPersistenceFailureCount()).toBeGreaterThan(0);
			// A first repair with the file still refused latches the session indeterminate before the mark.
			const firstRepair = await sessionManager.recoverPersistenceFromCurrentState().then(
				() => "the first repair wrote the file",
				(error: unknown) => error,
			);
			expect(firstRepair instanceof SessionPersistenceIndeterminateError ? "latched" : String(firstRepair)).toBe(
				"latched",
			);
			expect(sessionManager.getPersistenceFailure() instanceof SessionPersistenceIndeterminateError).toBe(true);
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			let repairFailure: unknown;
			let repairs = 0;
			let countedForTheRepair = 0;
			// The repair runs inside the mark's own write, which is where a session repairs a file it could not
			// account for: the write that follows it lands, and only the latch moved the count.
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (repairs === 0) {
					repairs++;
					disk.full = fail;
					const counted = sessionManager.getPersistenceFailureCount();
					repairFailure = await sessionManager
						.recoverPersistenceFromCurrentState()
						.then(() => "the repair wrote the file")
						.catch((error: unknown) => error);
					countedForTheRepair = sessionManager.getPersistenceFailureCount() - counted;
					disk.full = false;
				}
				await patchEntries(batch);
			});
			const marked = await recovery
				.markKeptTurns()
				?.then(() => "written" as const)
				.catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
			patches.mockRestore();
			disk.full = false;
			// Nothing of this row writes after it: a write left in flight lands in the row after it.
			await Bun.sleep(50);
			expect(repairs).toBe(1);
			// The repair threw its own failure to its own caller, and the session counted it there.
			expect(
				repairFailure instanceof SessionPersistenceIndeterminateError
					? "the repair latched a failure it could not settle"
					: repairFailure instanceof Error
						? repairFailure.message
						: String(repairFailure),
			).toBe(fail ? "the repair latched a failure it could not settle" : "the repair wrote the file");
			// The count the mark reads moves for what the repair latched, and for nothing else of its own.
			expect(countedForTheRepair).toBe(fail ? 1 : 0);
			const latched = sessionManager.getPersistenceFailure();
			expect(marked).toBe(fail ? `The marks of the kept turns were not written: ${latched?.message}` : "written");
			// The mark's own write landed either way. A mark reported refused keeps its turn for the next one,
			// which writes the same `continued` again rather than a second mark.
			expect(continuedTurns(sessionManager)).toEqual([`assistant[text:${FIRST_TEXT}]`]);
			expect((await Bun.file(file).text()).includes('"continued":true')).toBe(true);
		},
	);

	// A close that takes the turns kept when it ends (here the fail-fast cap on a stated wait past
	// `retry.maxDelayMs`) waits for its terminal turn's write first, and the run it ended goes on meanwhile: a
	// newer stream of that run can stall after its text, and the session keeps that turn too. The close's marks
	// take it with the turns it read before its first await. A write of those marks that fails leaves them all
	// unmarked, so the close keeps every one of them back for the next mark, the late one too: a close that
	// kept back only the turns it read first would leave the late turn unmarked for good, and a reopen would
	// drop the first half of an answer its continuation finished. With the write let through
	// (`failWrite: false`) the close marks the late turn itself; that row is the control.
	it.each([{ failWrite: false }, { failWrite: true }] as const)(
		"keeps back a turn kept while a close waits for its terminal turn, when the close's marks fail (failWrite: $failWrite)",
		async ({ failWrite }) => {
			const model = getBundledModel(PROVIDER, PRIMARY);
			if (!model) throw new Error(`Expected bundled ${PROVIDER}/${PRIMARY}`);
			const sessionManager = sessions.createSessionManager();
			const authStorage = await AuthStorage.create(
				path.join(sessions.tempDir.path(), `late-kept-turn-${failWrite}.db`),
			);
			authStorage.keys.setRuntime(PROVIDER, "test-key");
			const settings = Settings.isolated({ "retry.baseDelayMs": 1, "retry.maxDelayMs": 100 });
			const modelRegistry = new ModelRegistry(
				authStorage,
				path.join(sessions.tempDir.path(), `late-kept-turn-${failWrite}.yml`),
				{ settings },
			);
			const router = new ModelRouter({ registry: modelRegistry, settings });
			const usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const prompt: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: "Answer in two parts" }],
				timestamp: 1,
			};
			// A rate limit that asks for a wait of about three hours, past `retry.maxDelayMs`.
			const capped: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { ...usage },
				stopReason: "error",
				errorMessage:
					'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after=11180.0005',
				timestamp: 2,
			};
			const late: AssistantMessage & { runId: string } = {
				role: "assistant",
				content: [{ type: "text", text: FIRST_TEXT }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { ...usage },
				stopReason: "error",
				errorMessage: "Anthropic stream stalled while waiting for the next event",
				errorId: AIError.create(AIError.Flag.Transient),
				runId: "a-run-of-this-session",
				timestamp: 3,
			};
			const messages: AgentMessage[] = [prompt, capped];
			sessionManager.appendMessage(prompt);
			let keptLate: boolean | undefined;
			const host = {
				agent: {
					state: { messages },
					appendMessage: (message: AgentMessage) => messages.push(message),
					replaceMessages: (replaced: AgentMessage[]) => messages.splice(0, messages.length, ...replaced),
				},
				sessionManager,
				persistedAssistantEntryId: () => undefined,
				settings,
				modelRegistry,
				configWarnings: [],
				model: () => model,
				requestedModel: () => model,
				modelRouter: () => router,
				contextFitsModel: () => true,
				getContextUsage: () => undefined,
				textOutputCommitted: () => true,
				thinkingLevel: () => undefined,
				configuredThinkingLevel: () => undefined,
				setThinkingLevel: () => {},
				thinkingLevelCeiling: () => undefined,
				isDisposed: () => false,
				isStreaming: () => false,
				isCompacting: () => false,
				// The run the close ended goes on: its newer stream may keep a turn.
				stopEnded: () => false,
				activeRunGeneration: () => 0,
				streamingEditAbortTriggered: () => false,
				promptGeneration: () => 0,
				promptSequence: () => 0,
				sessionId: () => sessionManager.getSessionId(),
				emitSessionEvent: async () => {},
				scheduleAgentContinue: () => {},
				// The close waits here for its terminal turn's write, after it took the saga and read the turns kept
				// then: a taken saga has its attempt count reset and still holds its retry promise until the close
				// releases it, which no other wait of this row sees. The run's newer stream stalls after its text
				// meanwhile, and its turn is written and kept.
				waitForSessionMessagePersistence: async (message: AgentMessage) => {
					if (message !== capped || keptLate !== undefined || !recovery.isRetrying || recovery.attempt !== 0) {
						return;
					}
					messages.push(late);
					sessionManager.appendMessage(late);
					keptLate = recovery.handleCommittedTextStreamStall(late);
				},
				appendSessionMessage: (message: AssistantMessage) => sessionManager.appendMessage(message),
				sessionMessageAlreadyPersisted: () => false,
				resolveActiveEditMode: () => "hashline",
				syncAfterModelChange: async () => {},
				resetCurrentResponsesProviderSession: () => {},
				maybeAutoRedeemReset: async () => ({ restored: false }),
				runAutoCompaction: async () => ({ continuationScheduled: false }),
				shakeForRequestBodyReadTimeout: async () => false,
				withBashBranchTransition: <T>(operation: () => T): T => operation(),
			} as unknown as TurnRecoveryHost;
			const recovery = new TurnRecovery(
				host,
				{ deferFallbackChainValidation: true },
				host.sessionManager as SessionManager,
			);
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			let refusedMarks = 0;
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (failWrite && refusedMarks === 0) {
					refusedMarks++;
					throw new Error("The marks of this close could not be written");
				}
				await patchEntries(batch);
			});
			try {
				// The cap ends the turn: nothing is retried.
				expect(await recovery.handleRetryableError(capped)).toBe(false);
				await recovery.waitForSagaEndWrites();
			} finally {
				patches.mockRestore();
				authStorage.close();
			}
			expect(keptLate).toBe(true);
			expect(refusedMarks).toBe(failWrite ? 1 : 0);
			// The close kept the late turn back when its marks failed, so the next mark writes it; with the
			// marks written, the close marked it and nothing is left kept.
			const next = recovery.markKeptTurns();
			expect(next !== undefined).toBe(failWrite);
			await next;
			expect(continuedTurns(sessionManager)).toEqual([`assistant[text:${FIRST_TEXT}]`]);
		},
	);

	// A store that stays refusing refuses the mark the next prompt writes as well. The turns stay kept across
	// both refusals, so one prompt that the store accepts writes one mark for the turn, not one for each
	// refusal. The no-refusal row beside it is the control.
	it.each([{ fail: false }, { fail: true }] as const)(
		"writes one mark after two refusals and a prompt the store accepts (fail: $fail)",
		async ({ fail }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
				{ stream: CONTINUED_ANSWER },
			]);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const continuation = `assistant[text:${CONTINUED_TEXT}]`;
			const publish = TurnRecovery.prototype.publishAnsweredRetry;
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
			const rewritten = Promise.withResolvers<void>();
			const finishRewrite = Promise.withResolvers<void>();
			let intercepted = false;
			let rejected = 0;
			let holdRewrite = false;
			let shaken: ShakeResult | undefined;
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (fail && rejected < 2 && batch.some(patch => patch.message?.continued)) {
					rejected++;
					throw new Error("The transcript could not be written");
				}
				return patchEntries(batch);
			});
			const rewrites = vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
				await rewriteEntries();
				if (!holdRewrite) return;
				rewritten.resolve();
				await finishRewrite.promise;
			});
			const held = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(async function (
				this: TurnRecovery,
				message?: AssistantMessage,
			) {
				if (intercepted || !message || conversation([message])[0] !== continuation)
					return publish.call(this, message);
				intercepted = true;
				holdRewrite = true;
				const shaking = session.shake("images").then(result => {
					shaken = result;
				});
				await Promise.race([
					rewritten.promise,
					shaking.then(() => {
						throw new Error("The shake finished without reaching its rewrite");
					}),
				]);
				const publication = publish.call(this, message);
				finishRewrite.resolve();
				await shaking;
				return publication;
			});
			try {
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
				expect(rejected).toBe(fail ? 1 : 0);
				sessions.answers = [{ stream: answer(FRESH_TEXT) }];
				await session.prompt("A second prompt while the mark still cannot be written");
				await session.waitForIdle();
			} finally {
				finishRewrite.resolve();
				held.mockRestore();
				rewrites.mockRestore();
				patches.mockRestore();
			}
			expect(intercepted).toBe(true);
			expect(rejected).toBe(fail ? 2 : 0);
			expect(shaken).toMatchObject({ imagesDropped: 1 });
			expect(shaken?.keptTurnMarksUnwritten ?? false).toBe(fail);
			expect(modelConversation(session.agent.state.messages)).toEqual(
				expect.arrayContaining([keptTurn, continuation]),
			);

			// The prompt the store accepts writes the one mark both refusals left to it.
			sessions.answers = [{ stream: answer(FRESH_TEXT) }];
			await session.prompt("And then?");
			await session.waitForIdle();
			const reopened = await sessions.reopen(sessionManager);
			const live = modelConversation(session.agent.state.messages).filter(part => part !== "user");
			expect(live).toEqual(expect.arrayContaining([keptTurn, continuation]));
			expect(modelConversation(reopened.buildSessionContext().messages).filter(part => part !== "user")).toEqual(
				live,
			);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
		},
	);

	// The end of an answered retry also reads the stored branch while it prepares the records, after its first
	// await. A read that throws there leaves no write to wait for, so the promise of the marks carries the
	// failure as it does for the read before the first await: the rebuild is left undone and says so, and the
	// turns stay kept for the next prompt. With the read let through (`failRead: false`) the same run marks
	// once; that row is the control.
	it.each([{ failRead: false }, { failRead: true }] as const)(
		"reports a later branch read that throws while the marks are prepared (failRead: $failRead)",
		async ({ failRead }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
				{ stream: CONTINUED_ANSWER },
			]);
			const continuation = `assistant[text:${CONTINUED_TEXT}]`;
			const publish = TurnRecovery.prototype.publishAnsweredRetry;
			const getBranchView = sessionManager.getBranchView.bind(sessionManager);
			const rewriteEntries = sessionManager.rewriteEntries.bind(sessionManager);
			const rewritten = Promise.withResolvers<void>();
			const finishRewrite = Promise.withResolvers<void>();
			let intercepted = false;
			let armed = false;
			let readThrew = false;
			let holdRewrite = false;
			let shaken: ShakeResult | undefined;
			const reads = vi.spyOn(sessionManager, "getBranchView").mockImplementation(() => {
				if (armed && new Error().stack?.includes("storedBranchFor")) {
					armed = false;
					readThrew = true;
					throw new Error("The stored branch for the continued mark could not be read");
				}
				return getBranchView();
			});
			const rewrites = vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
				await rewriteEntries();
				if (!holdRewrite) return;
				rewritten.resolve();
				await finishRewrite.promise;
			});
			const held = vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(async function (
				this: TurnRecovery,
				message?: AssistantMessage,
			) {
				if (intercepted || !message || conversation([message])[0] !== continuation)
					return publish.call(this, message);
				intercepted = true;
				holdRewrite = true;
				const shaking = session.shake("images").then(result => {
					shaken = result;
				});
				await Promise.race([shaking, rewritten.promise]);
				armed = failRead;
				const publication = publish.call(this, message).catch(() => {});
				finishRewrite.resolve();
				await publication;
				await shaking;
			});
			try {
				await session.prompt("Answer in two parts");
				await session.waitForIdle();
			} finally {
				finishRewrite.resolve();
				held.mockRestore();
				rewrites.mockRestore();
				reads.mockRestore();
			}
			expect(intercepted).toBe(true);
			expect(readThrew).toBe(failRead);
			expect(shaken).toMatchObject({ imagesDropped: 1 });
			// Nothing was written and nothing was refused: the shake says the marks could not be read.
			expect(shaken?.keptTurnMarksUnwritten ?? false).toBe(false);
			expect(shaken?.keptTurnMarksUnread ?? false).toBe(failRead);
			expect(formatShakeSummary({ ...shaken!, mode: "images" })).not.toContain("was not written");
			expect(modelConversation(session.agent.state.messages)).toContain(`assistant[text:${FIRST_TEXT}]`);

			// The marks the read left unwritten are written by the next prompt, so the file holds the whole
			// answer the live list does.
			sessions.answers = [{ stream: answer(FRESH_TEXT) }];
			await session.prompt("And then?");
			await session.waitForIdle();
			const reopened = await sessions.reopen(sessionManager);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const live = modelConversation(session.agent.state.messages).filter(part => part !== "user");
			expect(live).toEqual(expect.arrayContaining([keptTurn, continuation]));
			expect(modelConversation(reopened.buildSessionContext().messages).filter(part => part !== "user")).toEqual(
				live,
			);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
		},
	);

	// A rebuild marks the kept turns itself, outside any saga: the turns a refused write left kept are prepared
	// again by the next `/shake`. A read that throws while that rebuild prepares them wrote nothing, so what it
	// reports is what it could not read, not a write a store refused. With the read let through
	// (`failRead: false`) the same shake writes the mark; that row is the control.
	it.each([{ failRead: false }, { failRead: true }] as const)(
		"reports a branch read that throws while a rebuild marks the kept turns (failRead: $failRead)",
		async ({ failRead }) => {
			const { sessionManager, session } = await sessionWithImage([
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
				{ stream: CONTINUED_ANSWER },
			]);
			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			const file = sessionManager.getSessionFile();
			expect(file).toBeTruthy();
			const disk = installFullDisk(candidate => candidate === file, false);
			const patchEntries = sessionManager.patchEntries.bind(sessionManager);
			let refused = 0;
			let written = 0;
			let shaking = false;
			const patches = vi.spyOn(sessionManager, "patchEntries").mockImplementation(async batch => {
				if (!batch.some(patch => patch.message?.continued)) return patchEntries(batch);
				if (shaking) {
					written++;
					return patchEntries(batch);
				}
				refused++;
				disk.full = true;
				await patchEntries(batch);
				disk.full = false;
			});
			await session.prompt("Answer in two parts");
			await session.waitForIdle();
			// The run's own mark was refused, so the turns are still kept and the file holds no mark.
			expect(refused).toBeGreaterThan(0);
			expect((await Bun.file(file!).text()).includes('"continued":true')).toBe(false);
			const getBranchView = sessionManager.getBranchView.bind(sessionManager);
			let armed = failRead;
			let readThrew = false;
			const reads = vi.spyOn(sessionManager, "getBranchView").mockImplementation(() => {
				if (armed && new Error().stack?.includes("storedBranchFor")) {
					armed = false;
					readThrew = true;
					throw new Error("The stored branch for the continued mark could not be read");
				}
				return getBranchView();
			});
			let shaken: ShakeResult | undefined;
			try {
				shaking = true;
				shaken = await session.shake("images");
			} finally {
				shaking = false;
				reads.mockRestore();
				patches.mockRestore();
				disk.full = false;
			}
			expect(readThrew).toBe(failRead);
			expect(written).toBe(failRead ? 0 : 1);
			expect(shaken).toMatchObject({ imagesDropped: 1 });
			// Nothing was refused in this rebuild: the shake says the marks could not be read, not unwritten.
			expect(shaken?.keptTurnMarksUnwritten ?? false).toBe(false);
			expect(shaken?.keptTurnMarksUnread ?? false).toBe(failRead);
			const summary = formatShakeSummary({ ...shaken!, mode: "images" });
			expect(summary).not.toContain("was not written");
			expect(summary.includes("could not be read")).toBe(failRead);
			expect(modelConversation(session.agent.state.messages)).toContain(keptTurn);

			// The mark the read left unwritten is written by the next prompt the store accepts.
			sessions.answers = [{ stream: answer(FRESH_TEXT) }];
			await session.prompt("And then?");
			await session.waitForIdle();
			const reopened = await sessions.reopen(sessionManager);
			expect(continuedTurns(reopened)).toEqual([keptTurn]);
		},
	);

	// `/shake thinking` and `/shake elide` rebuild the live context the same way before the end of a run with no saga
	// open: the kept turns are marked, and the run's end finds its last failed turn. The file starts with a turn that
	// holds what the mode removes; for `elide`, a long answer after it keeps it out of the recent tail a manual shake
	// protects.
	it.each([
		{
			mode: "thinking",
			first: [
				{ type: "thinking", thinking: "Weigh the parts first.", thinkingSignature: "signature" },
				{ type: "text", text: "The parts are weighed." },
			],
			question: "Weigh the parts",
			dropped: { thinkingBlocksDropped: 1 },
		},
		{
			mode: "elide",
			first: [{ type: "text", text: "An earlier answer. ".repeat(1_500) }],
			question: `Read this:\n\`\`\`\n${"const part = 1;\n".repeat(400)}\`\`\``,
			dropped: { blocksDropped: 1 },
		},
	] as const)(
		"keeps the kept turns of a run with no saga open in the context /shake $mode rewrites before that run's end",
		async ({ mode, first, question, dropped }) => {
			const sessionManager = sessions.createSessionManager();
			const usage: AssistantMessage["usage"] = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: question }], timestamp: 1 });
			sessionManager.appendMessage({
				role: "assistant",
				content: [...first],
				api: "anthropic-messages",
				provider: PROVIDER,
				model: PRIMARY,
				usage,
				stopReason: "stop",
				timestamp: 2,
			});
			sessions.answers = [{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME }];
			const session = await sessions.startSession(sessionManager, {
				messages: sessionManager.buildSessionContext().messages,
			});
			let shaken: unknown;
			await beforeRunEnd(session, async () => {
				shaken = await session.shake(mode);
				await expectShakenContextReopens(session, sessionManager);
			});
			expect(shaken).toMatchObject(dropped);

			const keptTurn = `assistant[text:${FIRST_TEXT}]`;
			expect(modelConversation(session.agent.state.messages)).toContain(keptTurn);
			const reopened = await sessions.reopen(sessionManager);
			expect(continuedTurns(reopened)).toEqual([keptTurn, keptTurn, keptTurn]);
			session.modelRegistry.clearSuppressedSelectors();
			expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
				await nextRequest(session.model, session.agent.state.messages),
			);
		},
	);

	// A context overflow fails the continuation of a cut stream, with no saga open. The overflow recovery compacts in
	// the run's end routine ({@link SessionMaintenance.checkCompaction}), before that run's end marks the kept turns,
	// and the compaction rebuilds the live context from the file: the rebuild keeps the kept turn only once it is
	// marked, and the continuation after the compaction sends it. The harness turns compaction off; this case turns
	// it on, with its continuation, and off the promotion to a larger model. The compaction's continuation first waits
	// 100 ms, and the compaction lets go of the history (its `finally`) just after it schedules that continuation; the
	// harness's wait ends in the same microtask queue, before that `finally`, so the continuation found the history
	// still being rewritten and skipped. Here each wait ends only after the work already queued, as a real one does.
	it("keeps the kept turn in the context an overflow compaction rebuilds before the run's end", async () => {
		const overflow = `event: error\ndata: ${JSON.stringify({
			type: "error",
			error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" },
		})}\n\n`;
		const { sessionManager, session } = await compactableSession(
			[
				{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME },
				{ stream: overflow },
				{ stream: answer(FRESH_TEXT) },
			],
			{ "compaction.enabled": true, "compaction.autoContinue": true, "contextPromotion.enabled": false },
		);
		const wait = sessions.schedulerWait.getMockImplementation();
		sessions.schedulerWait.mockImplementation(async (delayMs, options) => {
			const queued = Promise.withResolvers<void>();
			setImmediate(queued.resolve);
			await queued.promise;
			return wait?.(delayMs, options);
		});
		let compacted = false;
		session.subscribe(event => {
			if (event.type === "auto_compaction_end" && event.result !== undefined) compacted = true;
		});
		await session.prompt("Answer in two parts");
		await session.waitForIdle();

		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		expect(compacted).toBe(true);
		expect(sessions.requests).toBe(4);
		expect(modelConversation(sessions.requestMessages.at(-1) ?? [])).toContain(keptTurn);
		const live = modelConversation(session.agent.state.messages);
		expect(live.at(-1)).toBe(`assistant[text:${FRESH_TEXT}]`);
		expect(live).toContain(keptTurn);
		const reopened = await sessions.reopen(sessionManager);
		expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(live);
		expect(continuedTurns(reopened)).toEqual([keptTurn]);
		session.modelRegistry.clearSuppressedSelectors();
		expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);
	});

	// Regression: cut streams until the continuation cap, and an Esc lands as
	// the last failed continuation's message ends, before its failure settles.
	// The live context keeps that turn and the next prompt sends it, but its
	// write ran after the Esc moved the session on and wrote nothing, so the
	// reopened request left it out.
	it("writes the last failed continuation an Esc lands on as its message ends, as the live context keeps it", async () => {
		sessions.answers = [{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + OVERLOADED_FRAME }];
		const sessionManager = sessions.createSessionManager();
		const session = await sessions.startSession(sessionManager);
		let aborted: Promise<void> | undefined;
		session.subscribe(event => {
			if (
				!aborted &&
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "error" &&
				sessions.requests === 4
			) {
				aborted = session.abort();
			}
		});
		await session.prompt("Answer in two parts");
		await session.waitForIdle();
		expect(aborted).toBeDefined();
		await aborted;
		await session.waitForIdle();

		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		expect(conversation(session.agent.state.messages)).toEqual(["user", keptTurn, keptTurn, keptTurn, keptTurn]);
		const reopened = await sessions.reopen(sessionManager);
		expect(branchConversation(reopened).filter(shape => shape === keptTurn)).toHaveLength(4);
		expect(continuedTurns(reopened)).toEqual([keptTurn, keptTurn, keptTurn]);
		expect(await nextRequest(session.model, reopened.buildSessionContext().messages)).toEqual(
			await nextRequest(session.model, session.agent.state.messages),
		);
	});

	// Regression guard: the kept turn's entry is written from a persistence
	// slot that can still be pending when the session continues the turn. A
	// reminder recorded first would sit in front of the turn in the file, and
	// the context rebuilt from it would lose the reminder.
	it("records a continue reminder only once the kept turn's own entry is written", async () => {
		const model = getBundledModel(PROVIDER, PRIMARY);
		if (!model) throw new Error(`Expected bundled ${PROVIDER}/${PRIMARY}`);
		const sessionManager = SessionManager.inMemory(sessions.tempDir.path());
		const prompt: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Answer in two parts" }],
			timestamp: 1,
		};
		const turn: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: FIRST_TEXT }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "Anthropic stream stalled while waiting for the next event",
			errorId: AIError.create(AIError.Flag.Transient),
			timestamp: 2,
		};
		const messages: AgentMessage[] = [prompt, turn];
		const turnWritten = Promise.withResolvers<void>();
		// The members a stream-stall continuation reads; the turn's slot settles when
		// the test says so, and its entry is found by the turn's persistence key.
		const host = {
			agent: { state: { messages }, appendMessage: (message: AgentMessage) => messages.push(message) },
			sessionManager,
			settings: Settings.isolated(),
			model: () => model,
			textOutputCommitted: () => true,
			stopEnded: () => false,
			activeRunGeneration: () => 0,
			isDisposed: () => false,
			streamingEditAbortTriggered: () => false,
			promptGeneration: () => 0,
			scheduleAgentContinue: () => {},
			waitForSessionMessagePersistence: (message: AgentMessage) =>
				message === turn ? turnWritten.promise : Promise.resolve(),
			persistedAssistantEntryId: () => undefined,
		} as unknown as TurnRecoveryHost;
		const reminderRecorded = Promise.withResolvers<void>();
		sessionManager.onEntryAppended = entry => {
			if (entry.type === "custom_message") reminderRecorded.resolve();
		};

		const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true }, sessionManager);
		expect(recovery.handleCommittedTextStreamStall(turn)).toBe(true);
		expect(modelConversation(messages)).toEqual([
			"user",
			`assistant[text:${FIRST_TEXT}]`,
			expect.stringMatching(/^developer:/),
		]);

		// The slot writes the turn's entry and settles.
		sessionManager.appendMessage(prompt);
		sessionManager.appendMessage(turn);
		turnWritten.resolve();
		await reminderRecorded.promise;

		expect(branchConversation(sessionManager)).toEqual([
			"user",
			`assistant[text:${FIRST_TEXT}]`,
			`custom:${CONTINUE_REMINDER_MESSAGE_TYPE}`,
		]);
	});

	// The marks an end promised are that publication's alone. A read that throws before the end's first await
	// leaves nothing to wait for, and the promise is dropped there: the turns are still kept, so a `/shake` or a
	// compaction long after the run takes them and writes them, rather than reading that failure again and leaving
	// the rebuild undone or failing a compaction on a write that was never refused. Both rows run every
	// publication of the end into the throw, and neither refuses a write.
	it("rebuilds at a /shake long after every publication of a run's end threw at its first read", async () => {
		const { sessionManager, session } = await sessionWithImage([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		]);
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		const continuation = `assistant[text:${CONTINUED_TEXT}]`;
		const { publishThrows, readThrows, refusedWrites, retryNotices } = await everyPublicationThrows(
			sessionManager,
			session,
			continuation,
		);
		const hasImage = (messages: readonly AgentMessage[]) =>
			messages.some(message => {
				if (!("content" in message) || !Array.isArray(message.content)) return false;
				return message.content.some(
					part => typeof part === "object" && part !== null && "type" in part && part.type === "image",
				);
			});
		expect(readThrows()).toBeGreaterThan(0);
		expect(publishThrows()).toBe(0);
		expect(retryNotices()).toEqual(expect.arrayContaining([expect.stringContaining(STORED_BRANCH_UNREAD)]));
		expect(refusedWrites()).toBe(0);
		expect(hasImage(session.agent.state.messages)).toBe(true);
		const shaken = (await within(session.shake("images"), "shake")) as ShakeResult;
		expect(shaken).toMatchObject({ imagesDropped: 1 });
		expect(shaken.keptTurnMarksUnwritten ?? false).toBe(false);
		expect(shaken.keptTurnMarksUnread ?? false).toBe(false);
		expect(hasImage(session.agent.state.messages)).toBe(false);
		expect(refusedWrites()).toBe(0);
		const reopened = await sessions.reopen(sessionManager);
		expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(
			expect.arrayContaining([keptTurn, continuation]),
		);
	}, 60_000);

	it("commits a compaction long after every publication of a run's end threw at its first read", async () => {
		const { sessionManager, session } = await compactableSession([
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		]);
		const keptTurn = `assistant[text:${FIRST_TEXT}]`;
		const continuation = `assistant[text:${CONTINUED_TEXT}]`;
		const { publishThrows, readThrows, refusedWrites, retryNotices } = await everyPublicationThrows(
			sessionManager,
			session,
			continuation,
		);
		expect(readThrows()).toBeGreaterThan(0);
		expect(publishThrows()).toBe(0);
		expect(retryNotices()).toEqual(expect.arrayContaining([expect.stringContaining(STORED_BRANCH_UNREAD)]));
		expect(refusedWrites()).toBe(0);
		const compacted = await within(
			session.compact().then(
				result => (result === undefined ? "no result" : "committed"),
				error => `threw: ${error instanceof Error ? error.message : String(error)}`,
			),
			"compact",
		);
		expect(compacted).toBe("committed");
		expect(refusedWrites()).toBe(0);
		const reopened = await sessions.reopen(sessionManager);
		expect(modelConversation(reopened.buildSessionContext().messages)).toEqual(
			expect.arrayContaining([keptTurn, continuation]),
		);
	}, 60_000);
});
