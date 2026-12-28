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
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type Model,
	streamSimple,
	type ToolResultMessage,
	toProviderContext,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, restoreLeftOutTurns } from "@oh-my-pi/pi-coding-agent/session/messages";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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

/** A Gemini answer whose only part is `text`, ending on `finishReason`, as one server-sent event. */
function geminiAnswer(text: string, finishReason: string): string {
	const chunk = {
		candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
	};
	return `data: ${JSON.stringify(chunk)}\n\n`;
}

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
				streamGoogle(
					requested as Model<"google-generative-ai">,
					toProviderContext(context, requested as Model<"google-generative-ai">),
					{
						...options,
						apiKey: `${requested.provider}-test-key`,
						fetch: geminiFetch as FetchImpl,
					},
				),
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
				streamGoogle(
					requested as Model<"google-generative-ai">,
					toProviderContext(context, requested as Model<"google-generative-ai">),
					{
						...options,
						apiKey: `${requested.provider}-test-key`,
						fetch: geminiFetch as FetchImpl,
					},
				),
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

	// Regression: a cut stream's continuation is aborted and `/compact`
	// rebuilds the live context without the unmarked kept turn; a later turn
	// that no new prompt starts then marked the turn anyway, so the context
	// rebuilt from the file held a turn the live one had dropped.
	it("leaves unmarked a kept turn the live context dropped before a later turn succeeded", async () => {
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
		await session.compact();
		expect(conversation(session.agent.state.messages)).toEqual(["user"]);

		await session.sendCustomMessage({ customType: "go-on", content: "Go on.", display: true }, { triggerTurn: true });
		await session.waitForIdle();

		const live = conversation(session.agent.state.messages);
		expect(live).toEqual(["user", `assistant[text:${CONTINUED_TEXT}]`]);
		const reopened = await sessions.reopen(sessionManager);
		expect(conversation(reopened.buildSessionContext().messages)).toEqual(live);
		expect(continuedTurns(reopened)).toEqual([]);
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

		const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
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
});
