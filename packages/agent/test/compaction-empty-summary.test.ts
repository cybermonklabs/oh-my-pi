import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	compact,
	generateBranchSummary,
	generateSummary,
	type SummaryOptions,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createAssistantMessage } from "./helpers";
import {
	captureFetch,
	HISTORY_TEXT,
	makePreparation,
	SPLIT_TURN,
	sonnet,
	TURN_PREFIX_TEXT,
	textReply,
	userMessage,
} from "./helpers/tagent2";

// A summary replaces the history it covers for every later request. An answer without text is therefore a failed
// request: it is asked again like any transient failure, and a compaction that gets no text fails.

const EMPTY_ANSWERS: [string, AssistantMessage][] = [
	["no content", createAssistantMessage([])],
	["only spaces", textReply("  \n")],
	["only reasoning", createAssistantMessage([{ type: "thinking", thinking: "What matters here?" }])],
];
/** Two tries without a wait between them. */
const TWICE: SummaryOptions = { oneshotRetry: { maxAttempts: 2, baseDelayMs: 0 } };

/** Answers the nth request with the nth of `replies`, and every later one with the last. */
function answering(...replies: AssistantMessage[]) {
	const requests: string[] = [];
	const completeImpl: SummaryOptions["completeImpl"] = async (_model, context) => {
		requests.push(JSON.stringify(context.messages));
		return replies[Math.min(requests.length, replies.length) - 1];
	};
	return { requests, completeImpl };
}

async function failureOf(pending: Promise<unknown>): Promise<Error> {
	const outcome = await pending.then(
		value => new Error(`expected a failure, got ${JSON.stringify(value)}`),
		(error: unknown) => error,
	);
	if (!(outcome instanceof Error)) throw new Error("expected an Error");
	return outcome;
}

const isTransient = (error: Error) => AIError.is(AIError.classify(error), AIError.Flag.Transient);

afterEach(() => {
	vi.useRealTimers();
});

describe("a history summary", () => {
	const summarize = (options: SummaryOptions) =>
		generateSummary([userMessage(HISTORY_TEXT)], sonnet(), 10_000, "k", undefined, undefined, undefined, options);

	it.each(EMPTY_ANSWERS)("is asked for again after an answer with %s", async (_name, empty) => {
		const { requests, completeImpl } = answering(empty, textReply("the summary"));
		expect(await summarize({ ...TWICE, completeImpl })).toBe("the summary");
		expect(requests).toHaveLength(2);
	});

	it.each(EMPTY_ANSWERS)("fails as a transient error when every answer has %s", async (_name, empty) => {
		const { requests, completeImpl } = answering(empty);
		const error = await failureOf(summarize({ ...TWICE, completeImpl }));
		expect(error.message).toBe("Summarization failed: the model answered without text");
		expect(isTransient(error)).toBe(true);
		expect(requests).toHaveLength(2);
	});

	it("keeps a good answer to the letter, after one request", async () => {
		const { requests, completeImpl } = answering(textReply("\n  ## Goal\nkept as it is \n"));
		expect(await summarize({ ...TWICE, completeImpl })).toBe("\n  ## Goal\nkept as it is \n");
		expect(requests).toHaveLength(1);
	});
});

it("a split turn's prefix without a summary fails the compaction, though its history has one", async () => {
	const completeImpl: SummaryOptions["completeImpl"] = async (_model, context) =>
		JSON.stringify(context.messages).includes(TURN_PREFIX_TEXT) ? textReply(" ") : textReply("history summary");
	const error = await failureOf(
		compact(makePreparation(SPLIT_TURN), sonnet(), "k", undefined, undefined, { ...TWICE, completeImpl }),
	);
	expect(error.message).toBe("Turn prefix summarization failed: the model answered without text");
	expect(isTransient(error)).toBe(true);
});

describe("a summary of the configured remote endpoint", () => {
	const chat = (content: unknown) => ({ choices: [{ message: { content } }] });
	const summarize = (path: string, response: unknown, options: SummaryOptions = {}) => {
		const { fetch, requests } = captureFetch(response);
		const settings = { remoteEnabled: true, remoteEndpoint: `https://summary.invalid/${path}` };
		const pending = compact(makePreparation({}, settings), sonnet(), "k", undefined, undefined, {
			...options,
			fetch,
		});
		return { pending, requests };
	};

	it.each([
		["an empty text", "compact", { summary: "" }],
		["only spaces", "compact", { summary: " \n" }],
		["an empty text (chat completions)", "v1/chat/completions", chat("")],
		["only spaces (chat completions)", "v1/chat/completions", chat(" \n")],
		["no text (chat completions)", "v1/chat/completions", chat(null)],
		["an empty part (chat completions)", "v1/chat/completions", chat([{ type: "text", text: "" }])],
		[
			"only reasoning (chat completions)",
			"v1/chat/completions",
			{ choices: [{ message: { reasoning_content: "What matters here?" } }] },
		],
	])("fails as a transient error with %s, after the summary's tries", async (_name, path, response) => {
		const { pending, requests } = summarize(path, response, TWICE);
		const error = await failureOf(pending);
		expect(error.message).toBe("Remote compaction returned no summary text");
		expect(isTransient(error)).toBe(true);
		expect(requests).toHaveLength(2);
	});

	it("sends an answer without text to a caller that owns the tries after one request", async () => {
		const { pending, requests } = summarize("compact", { summary: "" }, { oneshotRetry: false });
		expect((await failureOf(pending)).message).toBe("Remote compaction returned no summary text");
		expect(requests).toHaveLength(1);
	});

	it("is asked for again after an answer without text", async () => {
		const replies = [{ summary: " " }, { summary: "the summary" }];
		let sent = 0;
		const fetch = async (_input: string | URL | Request, _init?: RequestInit) =>
			Response.json(replies[Math.min(++sent, replies.length) - 1]);
		const summary = await generateSummary(
			[userMessage(HISTORY_TEXT)],
			sonnet(),
			10_000,
			"k",
			undefined,
			undefined,
			undefined,
			{ ...TWICE, fetch, remoteEndpoint: "https://summary.invalid/compact" },
		);
		expect(summary).toBe("the summary");
		expect(sent).toBe(2);
	});

	/** Sends `replies` in turn from the configured endpoint, and records when each request was sent. */
	function endpoint(...replies: unknown[]) {
		const sent: number[] = [];
		const fetch = async (_input: string | URL | Request, _init?: RequestInit) => {
			sent.push(performance.now());
			return Response.json(replies[Math.min(sent.length, replies.length) - 1]);
		};
		return { sent, fetch };
	}

	const summarizeRemotely = (signal: AbortSignal | undefined, options: SummaryOptions) =>
		generateSummary([userMessage(HISTORY_TEXT)], sonnet(), 10_000, "k", signal, undefined, undefined, {
			...options,
			remoteEndpoint: "https://summary.invalid/compact",
		});

	it("waits the summary's backoff before it asks again after an answer without text", async () => {
		// A real wait of at most 0.1 s: the row measures the time between the two requests, which only the timer the
		// summary itself waits on can set.
		const backoffMs = 100;
		const { sent, fetch } = endpoint({ summary: " " }, { summary: "the summary" });
		const waits: number[] = [];
		const summary = await summarizeRemotely(undefined, {
			fetch,
			oneshotRetry: { maxAttempts: 2, baseDelayMs: backoffMs, onRetry: info => waits.push(info.delayMs) },
		});
		expect(summary).toBe("the summary");
		// The first step of the backoff, less its jitter of up to a quarter.
		expect(waits).toHaveLength(1);
		expect(waits[0]).toBeGreaterThanOrEqual(backoffMs * 0.75);
		expect(sent).toHaveLength(2);
		expect(sent[1] - sent[0]).toBeGreaterThanOrEqual(waits[0]);
	});

	it.each([
		["as the wait starts", (cancel: () => void) => cancel()],
		// onRetry runs just before the wait; a microtask runs once its timer is set.
		["while the wait runs", (cancel: () => void) => queueMicrotask(cancel)],
	])("asks no more when the summary is cancelled %s, and fails with the caller's reason", async (_when, schedule) => {
		const { sent, fetch } = endpoint({ summary: " " }, { summary: "the summary" });
		const controller = new AbortController();
		const started = performance.now();
		const error = await failureOf(
			summarizeRemotely(controller.signal, {
				fetch,
				oneshotRetry: {
					maxAttempts: 2,
					baseDelayMs: 10_000,
					onRetry: () => schedule(() => controller.abort(new Error("cancelled by the user"))),
				},
			}),
		);
		expect(error.message).toBe("cancelled by the user");
		expect(sent).toHaveLength(1);
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it.each([
		["without a message", { choices: [{}] }],
		["whose message is no object", { choices: [{ message: "the summary" }] }],
	])("takes a chat completions reply %s for malformed, after one request", async (_name, response) => {
		const { pending, requests } = summarize("v1/chat/completions", response, TWICE);
		expect((await failureOf(pending)).message).toBe("Remote compaction response missing choices[0].message.content");
		expect(requests).toHaveLength(1);
	});

	it("fails a chat completions reply that a content filter stopped as blocked, after one request", async () => {
		const { pending, requests } = summarize(
			"v1/chat/completions",
			{ choices: [{ finish_reason: "content_filter", message: { role: "assistant", content: null } }] },
			TWICE,
		);
		const error = await failureOf(pending);
		expect(error.message).toBe("Remote compaction was blocked by the provider's content filter");
		expect(AIError.is(AIError.classify(error), AIError.Flag.ContentBlocked)).toBe(true);
		expect(requests).toHaveLength(1);
	});

	it.each([
		["compact", { summary: " the summary" }],
		["v1/chat/completions", chat(" the summary")],
	])("keeps a good answer of /%s to the letter", async (path, response) => {
		expect((await summarize(path, response).pending).summary).toBe(" the summary");
	});
});

describe("a branch summary", () => {
	/** Summarizes a branch, running out each wait between two tries. */
	async function summarize(...replies: AssistantMessage[]) {
		vi.useFakeTimers();
		const { requests, completeImpl } = answering(...replies);
		let settled = false;
		const pending = generateBranchSummary(
			[
				{
					type: "message",
					id: "entry-0",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					message: userMessage("leave this branch", 0),
				},
			],
			{ model: sonnet(), apiKey: "k", signal: new AbortController().signal, completeImpl },
		).finally(() => {
			settled = true;
		});
		for (let turn = 0; turn < 500 && !settled; turn++) {
			await Promise.resolve();
			vi.advanceTimersByTime(100);
		}
		return { result: await pending, requests };
	}

	it.each(EMPTY_ANSWERS)("is asked for again after an answer with %s", async (_name, empty) => {
		const { result, requests } = await summarize(empty, textReply("branch summary"));
		expect(result.summary).toContain("branch summary");
		expect(requests).toHaveLength(2);
	});

	it.each(EMPTY_ANSWERS)("is an error with the flags of the answer when every answer has %s", async (_name, empty) => {
		const { result, requests } = await summarize(empty);
		expect(result.error).toBe("the model answered without text");
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.EmptyResponse)).toBe(true);
		expect(requests).toHaveLength(3);
	});
});
