/**
 * The end of a retry saga reads where the stored branch ends before its first await, so that a close delayed past a
 * newer turn's input writes none of its records after that input. That read throws on a session read from its newest
 * compaction on once its resume record no longer holds, and on a storage failure
 * (`SessionManager.readReducer` raises `SessionHistoryNotLoadedError`): `storedLastMessage` reads the branch through
 * the reducer whenever `isHistoryLoaded()` is false.
 *
 * Each row holds that end to one guarantee when the read throws: the taken saga is released, so `prompt()` and
 * `waitForIdle()` settle; the publication resolves, as the read's failure is one the user is told of, so the answer's
 * own handling goes on; it never throws where its caller chains a `catch`; the user is told, by a notice that names
 * each record not saved (the failed turn with its error, the reminder that continues a cut-off answer); and the
 * record whose place depends on the branch end is not written while `auto_retry_end` still goes out. Each row's
 * control is the same instrument where a read succeeds.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import {
	answer,
	branchConversation,
	CONTINUED_ANSWER,
	CONTINUED_TEXT,
	conversation,
	FRESH_TEXT,
	MESSAGE_START_FRAME,
	RATE_LIMIT_FRAME,
	TEXT_FRAMES,
	useKeptTurnSessions,
} from "./helpers/kept-turn-session";

/** What the refused read of the stored branch says. */
const READ_REFUSED = "The stored branch could not be read";
/** What the append of the continue reminder that throws after the session recorded it says. */
const REMINDER_APPEND_REFUSED = "storage refused the continue reminder's append";
/** A server error the retry policy retries until its budget is spent. */
const SERVER_ERROR = "503 service unavailable: overloaded_error";

/**
 * How long a wait may run before a row calls it pending. Deliberate wall clock: a wait nothing settles differs from
 * a slow one only against it, and no mocked clock drives a promise the product never settles. The wait is
 * microseconds when it ends.
 */
const BOUND_MS = 5_000;

/** What one call of a publication did. */
type PublicationCall = { kind: "threw" | "resolved" | "rejected"; error?: unknown };

/** The outcome of `work`, or a line saying it is still pending after {@link BOUND_MS}. */
function within<T>(work: Promise<T>, label: string): Promise<T | string> {
	return Promise.race([work, Bun.sleep(BOUND_MS).then(() => `${label}: still pending after ${BOUND_MS} ms`)]);
}

/** The text of `error`. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Makes `sessionManager` refuse each read of the stored branch's end while `armed()` holds, as a session read from
 * its newest compaction on refuses it once its records no longer hold: it reports its history unloaded, and its
 * reducer read of the last message throws. With `every`, each other reducer read throws too, as they all do in that
 * session; else they answer as they do. The count is of refused reads.
 */
function refuseBranchEndReads(sessionManager: SessionManager, armed: () => boolean, every = false): { throws: number } {
	const isHistoryLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
	const readReducer = sessionManager.readReducer.bind(sessionManager);
	const refused = { throws: 0 };
	vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => (armed() ? false : isHistoryLoaded()));
	vi.spyOn(sessionManager, "readReducer").mockImplementation((...args: Parameters<typeof readReducer>) => {
		if (!armed() || (!every && args[0] !== lastMessageReducer)) return readReducer(...args);
		refused.throws++;
		throw new Error(READ_REFUSED);
	});
	return refused;
}

/** The events of `session` each row reads. */
function recordEvents(session: AgentSession): {
	notices: Extract<AgentSessionEvent, { type: "notice" }>[];
	retryEnds: Extract<AgentSessionEvent, { type: "auto_retry_end" }>[];
} {
	const events = {
		notices: [] as Extract<AgentSessionEvent, { type: "notice" }>[],
		retryEnds: [] as Extract<AgentSessionEvent, { type: "auto_retry_end" }>[],
	};
	session.subscribe(event => {
		if (event.type === "notice") events.notices.push(event);
		if (event.type === "auto_retry_end") events.retryEnds.push(event);
	});
	return events;
}

/** `prompt(text)` on `session`, then its idle wait, each within {@link BOUND_MS}. */
async function promptWithin(session: AgentSession, text: string): Promise<{ prompt: unknown; idle: unknown }> {
	const prompt = await within(
		session.prompt(text).then(
			() => "done",
			error => `threw: ${messageOf(error)}`,
		),
		"prompt",
	);
	const idle = await within(
		session.waitForIdle().then(() => "idle"),
		"waitForIdle",
	);
	return { prompt, idle };
}

/** The `retryRecovery` status of every assistant entry `sessionManager` holds, in file order. */
function storedRecoveries(sessionManager: SessionManager): (string | undefined)[] {
	return sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" ? [entry.message.retryRecovery?.status] : [],
		);
}

/**
 * The error message of each failed assistant turn appended to `sessionManager` while `closing()` holds, in append
 * order: the window a retry policy's close writes its failed turn in.
 */
function recordCloseWrites(sessionManager: SessionManager, closing: () => boolean): (string | undefined)[] {
	const appendMessage = sessionManager.appendMessage.bind(sessionManager);
	const writes: (string | undefined)[] = [];
	vi.spyOn(sessionManager, "appendMessage").mockImplementation((...args: Parameters<typeof appendMessage>) => {
		const [message] = args;
		if (closing() && message.role === "assistant" && message.stopReason === "error") {
			writes.push(message.errorMessage);
		}
		return appendMessage(...args);
	});
	return writes;
}

describe("the end of a retry whose read of the stored branch throws", () => {
	const sessions = useKeptTurnSessions();

	/**
	 * A session whose first answer a rate limit cuts off after its text, and whose continuation answers it: the reply
	 * takes the retry into the answered retry, and each publication of that retry's end is a row's subject. The reads
	 * of the first `refusals` publications that reach one are refused, inside the publication's own synchronous call,
	 * which is the window the end reads it in.
	 */
	async function answeredRetryRun(refusals: number) {
		const sessionManager = sessions.createSessionManager();
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const session = await sessions.startSession(sessionManager);
		const events = recordEvents(session);
		const continuation = `assistant[text:${CONTINUED_TEXT}]`;
		const publish = TurnRecovery.prototype.publishAnsweredRetry;
		const calls: PublicationCall[] = [];
		let armed = false;
		let left = refusals;
		let recovery: TurnRecovery | undefined;
		let reply: AssistantMessage | undefined;
		const refused = refuseBranchEndReads(sessionManager, () => armed);
		// Not `async`: a publication that throws must throw to its caller here, as the product's would.
		vi.spyOn(TurnRecovery.prototype, "publishAnsweredRetry").mockImplementation(function (
			this: TurnRecovery,
			message?: AssistantMessage,
		) {
			if (!message || conversation([message])[0] !== continuation) return publish.call(this, message);
			recovery ??= this;
			reply ??= message;
			const before = refused.throws;
			armed = left > 0;
			try {
				const published = publish.call(this, message);
				published.then(
					() => calls.push({ kind: "resolved" }),
					error => calls.push({ kind: "rejected", error }),
				);
				return published;
			} catch (error) {
				calls.push({ kind: "threw", error });
				throw error;
			} finally {
				armed = false;
				if (refused.throws > before) left--;
			}
		});
		const outcome = await promptWithin(session, "Answer in two parts");
		// A rejected publication is recorded a tick after its call.
		await Bun.sleep(0);
		return { session, sessionManager, events, calls, refused, outcome, recovery, reply, publish };
	}

	it("releases the saga, and prompt() and waitForIdle() settle, when every publication's read throws", async () => {
		const run = await answeredRetryRun(Number.POSITIVE_INFINITY);
		expect(run.refused.throws).toBeGreaterThan(0);
		expect(run.outcome).toEqual({ prompt: "done", idle: "idle" });
		expect(run.session.isRetrying).toBe(false);
		// No later message is queued for good: the next prompt is sent and answered.
		sessions.answers = [{ stream: answer(FRESH_TEXT) }];
		expect(await promptWithin(run.session, "And then?")).toEqual({ prompt: "done", idle: "idle" });
		expect(conversation(run.session.agent.state.messages)).toContain(`assistant[text:${FRESH_TEXT}]`);
	}, 60_000);

	// The first refused publication is the end: its failure clears the answered retry, so this case too settles only
	// because that failed end releases the saga, as the every-throw case does.
	it("releases the saga, and the waits settle, when only the first read throws (one-throw control)", async () => {
		const run = await answeredRetryRun(1);
		expect(run.refused.throws).toBe(1);
		expect(run.outcome).toEqual({ prompt: "done", idle: "idle" });
		expect(run.session.isRetrying).toBe(false);
		sessions.answers = [{ stream: answer(FRESH_TEXT) }];
		expect(await promptWithin(run.session, "And then?")).toEqual({ prompt: "done", idle: "idle" });
		expect(conversation(run.session.agent.state.messages)).toContain(`assistant[text:${FRESH_TEXT}]`);
	}, 60_000);

	it("publishes the end, and the waits settle, when no read is refused (no-throw control)", async () => {
		const run = await answeredRetryRun(0);
		expect(run.refused.throws).toBe(0);
		expect(run.outcome).toEqual({ prompt: "done", idle: "idle" });
		expect(run.session.isRetrying).toBe(false);
		expect(run.calls.map(call => call.kind)).toContain("resolved");
		expect(run.calls.filter(call => call.kind !== "resolved")).toEqual([]);
		expect(run.events.retryEnds.map(event => event.success)).toEqual([true]);
		expect(run.events.notices).toEqual([]);
	}, 60_000);

	// The failure is one the user is told of (the notice row below): the answer's own handling, which awaits the
	// publication, goes on past it to the reply's usage report and credential pin.
	it("resolves the publication when its read throws, as the user is told, and a later publication of the reply settles", async () => {
		const run = await answeredRetryRun(Number.POSITIVE_INFINITY);
		expect(run.refused.throws).toBeGreaterThan(0);
		const returned = run.calls.filter(call => call.kind !== "threw");
		expect(returned.length).toBeGreaterThan(0);
		expect(returned.map(call => ({ kind: call.kind, error: call.error }))).toEqual(
			returned.map(() => ({ kind: "resolved" as const, error: undefined })),
		);
		// The answered retry holds no saga that nothing releases: a publication after the failure settles.
		const later = await within(
			Promise.resolve()
				.then(() => run.publish.call(run.recovery!, run.reply))
				.then(
					() => "settled",
					() => "settled",
				),
			"a later publication",
		);
		expect(later).toBe("settled");
	}, 60_000);

	it("never throws from a publication, so the catch its caller chains gets the failure", async () => {
		const run = await answeredRetryRun(Number.POSITIVE_INFINITY);
		expect(run.refused.throws).toBeGreaterThan(0);
		expect(run.calls.length).toBeGreaterThan(0);
		expect(run.calls.filter(call => call.kind === "threw").map(call => messageOf(call.error))).toEqual([]);
	}, 60_000);

	it("tells the user that the end could not read the stored branch, and the retry indicator still ends", async () => {
		const run = await answeredRetryRun(Number.POSITIVE_INFINITY);
		expect(run.refused.throws).toBeGreaterThan(0);
		expect(run.events.retryEnds.map(event => event.success)).toEqual([true]);
		expect(run.events.notices.map(({ level, source }) => ({ level, source }))).toEqual([
			{ level: "warning", source: "retry" },
		]);
		expect(run.events.notices[0]?.message).toContain(READ_REFUSED);
	}, 60_000);

	/**
	 * The run of {@link answeredRetryRun}, with each read of the branch end refused for the whole prompt when
	 * `refuse` holds, as a session refuses it until its history is loaded again: the answered retry's end, and the
	 * record of the reminder that continues the cut-off answer, read it in that window. With `reminderRecorded`, the
	 * append of that reminder throws {@link REMINDER_APPEND_REFUSED} once the session has recorded it. The file is
	 * opened again after.
	 */
	async function wholePromptRun(refuse: boolean, reminderRecorded = false) {
		const sessionManager = sessions.createSessionManager();
		sessions.answers = [
			{ stream: MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME },
			{ stream: CONTINUED_ANSWER },
		];
		const session = await sessions.startSession(sessionManager);
		const events = recordEvents(session);
		let armed = refuse;
		const refused = refuseBranchEndReads(sessionManager, () => armed);
		const appendCustom = sessionManager.appendCustomMessageEntry.bind(sessionManager);
		vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementation(
			(...args: Parameters<typeof appendCustom>) => {
				const id = appendCustom(...args);
				if (reminderRecorded && args[0] === "continue-reminder") throw new Error(REMINDER_APPEND_REFUSED);
				return id;
			},
		);
		let outcome: { prompt: unknown; idle: unknown };
		try {
			outcome = await promptWithin(session, "Answer in two parts");
		} finally {
			armed = false;
		}
		const reopened = await sessions.reopen(sessionManager);
		return {
			session,
			events,
			refused,
			outcome,
			branch: branchConversation(reopened),
			recoveries: storedRecoveries(reopened),
		};
	}

	it("settles the answered retry, and the waits, when the reads are refused for the whole prompt", async () => {
		const run = await wholePromptRun(true);
		expect(run.refused.throws).toBeGreaterThan(0);
		expect(run.outcome).toEqual({ prompt: "done", idle: "idle" });
		expect(run.session.isRetrying).toBe(false);
		expect(run.events.retryEnds.map(event => event.success)).toEqual([true]);
	}, 60_000);

	// The reminder is a record of its own, after the kept turn: a reload without it sends the model the cut-off
	// answer with no request to continue it. The control's file holds it, so its absence is observable.
	it("names the continue reminder a refused read left unsaved", async () => {
		const control = await wholePromptRun(false);
		expect(control.refused.throws).toBe(0);
		expect(control.branch).toContain("custom:continue-reminder");
		expect(control.events.notices).toEqual([]);
		const run = await wholePromptRun(true);
		expect(run.refused.throws).toBeGreaterThan(0);
		expect(run.branch).not.toContain("custom:continue-reminder");
		expect(run.events.notices.map(({ level, source, message }) => ({ level, source, message }))).toContainEqual({
			level: "warning",
			source: "retry",
			message: `The session could not save the reminder to continue the interrupted answer (${READ_REFUSED}). So a reloaded session does not hold it.`,
		});
	}, 60_000);

	// The append records the reminder, then throws: the reopened file holds it, so "does not hold it" would be false.
	// The row above, whose refused read leaves the reminder unwritten, is the control.
	it("says the continue reminder may not be saved yet when its append throws after the session recorded it", async () => {
		const run = await wholePromptRun(false, true);
		expect(run.refused.throws).toBe(0);
		expect(run.outcome).toEqual({ prompt: "done", idle: "idle" });
		expect(run.branch.filter(item => item === "custom:continue-reminder")).toEqual(["custom:continue-reminder"]);
		expect(run.events.notices.map(({ level, source, message }) => ({ level, source, message }))).toEqual([
			{
				level: "warning",
				source: "retry",
				message: `The session's write of the reminder to continue the interrupted answer failed (${REMINDER_APPEND_REFUSED}). So it may not have saved the reminder yet, and a reloaded session may not hold it.`,
			},
		]);
		expect(run.session.unsavedRecordWarnings).toBe(1);
	}, 60_000);

	// The stamps read the branch through its entries, not its end: a refused end read leaves them as the control's.
	it("writes the retried turns' recovery stamps as the control does when the reads are refused for the whole prompt", async () => {
		const control = await wholePromptRun(false);
		expect(control.recoveries).toContain("recovered");
		const run = await wholePromptRun(true);
		expect(run.refused.throws).toBeGreaterThan(0);
		expect(run.recoveries).toEqual(control.recoveries);
	}, 60_000);

	/**
	 * A session whose every request fails with {@link SERVER_ERROR}: one retry, then the close that ends the spent
	 * budget, which writes the failed turn after the stored branch end it read. The close runs inside the retry
	 * policy's window: with `refuse`, each read of that end inside it is refused, and `closeWrites` holds each failed
	 * turn appended inside it. With `every`, each reducer read is refused, in the window of the close's policy call
	 * alone (the first call's would stop the retry before it is sent). With `stale`, an entry lands outside the
	 * session's message writes just before that call, so the session's index of written turns must be read again.
	 */
	async function spentBudgetRun(refuse: boolean, every = false, stale = false) {
		const sessionManager = sessions.createSessionManager();
		const mock = createMockModel({ handler: { throw: SERVER_ERROR } });
		const session = await sessions.startSession(sessionManager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings: { "retry.modelFallback": false, "retry.maxRetries": 1 },
		});
		const events = recordEvents(session);
		let armed = false;
		let closing = false;
		let calls = 0;
		const refused = refuseBranchEndReads(sessionManager, () => armed, every);
		const closeWrites = recordCloseWrites(sessionManager, () => closing);
		const handle = TurnRecovery.prototype.handleRetryableError;
		vi.spyOn(TurnRecovery.prototype, "handleRetryableError").mockImplementation(
			async function (this: TurnRecovery, message, options) {
				calls++;
				if (stale && calls > 1) sessionManager.appendCustomEntry("retry-end-read-test", {});
				armed = refuse && (!every || calls > 1);
				closing = true;
				try {
					return await handle.call(this, message, options);
				} finally {
					armed = false;
					closing = false;
				}
			},
		);
		const outcome = await promptWithin(session, "Answer while the server is down");
		await sessionManager.flush();
		return { session, sessionManager, events, refused, closeWrites, outcome };
	}

	it.each([{ refuse: false }, { refuse: true }] as const)(
		"releases the saga of a spent budget's close, and the waits settle (refuse: $refuse)",
		async ({ refuse }) => {
			const run = await spentBudgetRun(refuse);
			expect(run.refused.throws > 0).toBe(refuse);
			expect(run.outcome).toEqual({ prompt: "done", idle: "idle" });
			expect(run.session.isRetrying).toBe(false);
		},
		60_000,
	);

	// With no branch end read, the close writes no failed turn: appended then, it could sit after a newer turn's
	// input. Without the refusal (`refuse: false`) the same close writes it; that row is the control. Only what the
	// close itself appends counts: after its publication settles, the run's own error handling has a write of its own.
	it.each([{ refuse: false }, { refuse: true }] as const)(
		"writes the failed turn of a spent budget only after a read of the branch end, and still ends the retry (refuse: $refuse)",
		async ({ refuse }) => {
			const run = await spentBudgetRun(refuse);
			expect(run.refused.throws > 0).toBe(refuse);
			expect(run.events.retryEnds.map(event => event.success)).toEqual([false]);
			const spent = run.closeWrites.filter(error => error?.startsWith("Retry budget"));
			expect(spent).toEqual(refuse ? [] : [`Retry budget exhausted after 1 retry: ${SERVER_ERROR}`]);
		},
		60_000,
	);

	// The run's terminal step still runs after the close (its rejection no longer aborts the route), and leaves the
	// turn the user was told of unwritten: the user gets the one notice.
	it("names in its warning the failed turn a spent budget's close did not write", async () => {
		const run = await spentBudgetRun(true);
		expect(run.refused.throws).toBeGreaterThan(0);
		expect(run.events.notices.map(({ level, source }) => ({ level, source }))).toEqual([
			{ level: "warning", source: "retry" },
		]);
		expect(run.events.notices[0]?.message).toBe(
			`The retry ended, but the session could not read the end of its saved conversation (${READ_REFUSED}). So it did not save the failed turn (Retry budget exhausted after 1 retry: ${SERVER_ERROR}).`,
		);
	}, 60_000);

	// The close's persistence checks before an append read the session too, when its index of written turns must be
	// read again. With every read refused, the close tries none of them: its failed turn is still named, and still not
	// written. With the index fresh (`stale: false`), the checks answer without a read; that row is the control.
	it.each([{ stale: false }, { stale: true }] as const)(
		"names the failed turn a spent budget's close did not write when every read of the session is refused (stale: $stale)",
		async ({ stale }) => {
			const run = await spentBudgetRun(true, true, stale);
			expect(run.refused.throws).toBeGreaterThan(0);
			expect(run.outcome).toEqual({ prompt: "done", idle: "idle" });
			expect(run.events.retryEnds.map(event => event.success)).toEqual([false]);
			expect(run.closeWrites.filter(error => error?.startsWith("Retry budget"))).toEqual([]);
			expect(run.events.notices.filter(notice => notice.source === "retry").map(notice => notice.message)).toEqual([
				`The retry ended, but the session could not read the end of its saved conversation (${READ_REFUSED}). So it did not save the failed turn (Retry budget exhausted after 1 retry: ${SERVER_ERROR}).`,
			]);
		},
		60_000,
	);
});
