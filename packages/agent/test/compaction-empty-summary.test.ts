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
	[
		"only a tool call",
		createAssistantMessage(
			[{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "notes.md" } }],
			"toolUse",
		),
	],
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
	const summarize = (path: string, response: unknown) => {
		const { fetch, requests } = captureFetch(response);
		const settings = { remoteEnabled: true, remoteEndpoint: `https://summary.invalid/${path}` };
		const pending = compact(makePreparation({}, settings), sonnet(), "k", undefined, undefined, { fetch });
		return { pending, requests };
	};

	it.each([
		["an empty text", "compact", { summary: "" }],
		["only spaces", "compact", { summary: " \n" }],
		["an empty text (chat completions)", "v1/chat/completions", chat("")],
		["only spaces (chat completions)", "v1/chat/completions", chat(" \n")],
		["no text (chat completions)", "v1/chat/completions", chat(null)],
		["an empty part (chat completions)", "v1/chat/completions", chat([{ type: "text", text: "" }])],
	])("fails as a transient error with %s", async (_name, path, response) => {
		const { pending, requests } = summarize(path, response);
		const error = await failureOf(pending);
		expect(error.message).toBe("Remote compaction returned no summary text");
		expect(isTransient(error)).toBe(true);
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

	it.each(EMPTY_ANSWERS)("is an error when every answer has %s", async (_name, empty) => {
		const { result, requests } = await summarize(empty);
		expect(result).toEqual({ error: "the model answered without text" });
		expect(requests).toHaveLength(3);
	});
});
