import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { CONTEXT_NOTES_ENTRY_TYPE } from "../../src/session/context-notes";
import {
	type CompactionSummaryMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	kPersistedSessionEntryId,
	type PersistedAssistantMessage,
} from "../../src/session/messages";
import {
	buildSessionContext,
	type BuildSessionContextOptions,
	CONTINUE_REMINDER_MESSAGE_TYPE,
	type StrippedToolCallsMarker,
} from "../../src/session/session-context";
import type { SessionEntry } from "../../src/session/session-entries";

const timestamp = "2026-07-09T00:00:00.000Z";

const user = (content: string) => ({ role: "user", content, timestamp: 1 }) as AgentMessage;
const toolCall = (id: string) => ({ type: "toolCall" as const, id, name: "write", arguments: {} });
const assistant = (stopReason: AssistantMessage["stopReason"], content: AssistantMessage["content"]): AgentMessage =>
	({
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 2,
	}) satisfies AssistantMessage;
const syntheticResult = (toolCallId: string) =>
	({
		role: "toolResult",
		toolCallId,
		toolName: "write",
		content: [{ type: "text", text: "Tool call was not executed because the provider stream ended with an error." }],
		details: { __synthetic: true, source: "assistant_stop_error", executed: false },
		isError: true,
		timestamp: 3,
	}) as AgentMessage;
const continuity = {
	entry: {
		type: "custom_message",
		customType: INTERRUPTED_THINKING_MESSAGE_TYPE,
		content: "preserved interrupted thinking",
		display: false,
		attribution: "agent",
	},
};

/** Linear branch e0 → e1 → …; non-message entries are passed as `{ entry }`. */
function chain(...items: Array<AgentMessage | { entry: Record<string, unknown> }>): SessionEntry[] {
	return items.map(
		(item, i) =>
			({
				id: `e${i}`,
				parentId: i ? `e${i - 1}` : null,
				timestamp,
				...("entry" in item ? item.entry : { type: "message", message: item }),
			}) as SessionEntry,
	);
}

/** Compact per-message shape: user text, assistant stop reason, or role. */
function shape(messages: AgentMessage[]): string[] {
	return messages.map(m =>
		m.role === "user" ? `user:${m.content}` : m.role === "assistant" ? `assistant:${m.stopReason}` : m.role,
	);
}

const transcript: BuildSessionContextOptions = { transcript: true };

describe("buildSessionContext snapcompact archives", () => {
	const entries = chain(
		user("before compaction"),
		{
			entry: {
				type: "compaction",
				summary: "summary",
				firstKeptEntryId: "e0",
				tokensBefore: 123,
				preserveData: {
					[snapcompact.PRESERVE_KEY]: {
						frames: [{ data: "base64-frame", mimeType: "image/png", cols: 10, rows: 10, chars: 100 }],
						totalChars: 100,
						truncatedChars: 0,
						textHead: "head",
						textTail: "tail",
					},
				},
			},
		},
		user("after compaction"),
	);

	it.each([
		["collapsed transcript", { transcript: true, collapseCompactedHistory: true }, false],
		["full transcript", transcript, true],
		["provider context", undefined, true],
	] as const)("%s summaries keep archive blocks: %p", (_label, options, kept) => {
		const summary = buildSessionContext(entries, undefined, undefined, options).messages.find(
			(m): m is CompactionSummaryMessage => m.role === "compactionSummary",
		);
		if (!summary) throw new Error("Expected a compaction summary message");
		if (kept) {
			expect(summary.images?.map(image => image.data)).toEqual(["base64-frame"]);
			expect(summary.blocks?.map(block => block.type)).toEqual(["text", "image", "text"]);
		} else {
			expect(summary.images).toBeUndefined();
			expect(summary.blocks).toBeUndefined();
		}
	});
});

describe("buildSessionContext dangling toolCalls", () => {
	// The tool is still executing at rebuild time: the assistant turn is persisted, its toolResult is not.
	const entries = chain(user("run it"), assistant("toolUse", [toolCall("call-1")]));

	it("strips a dangling toolCall from the transcript but keeps the turn with a stripped marker", () => {
		const turn = buildSessionContext(entries, undefined, undefined, transcript).messages.find(
			m => m.role === "assistant",
		);
		// The content-less turn survives so the TUI renders a placeholder row.
		expect(turn?.content).toEqual([]);
		expect((turn as AgentMessage & StrippedToolCallsMarker).strippedToolCalls).toBe(1);
	});

	it("keeps an in-flight toolCall in the transcript", () => {
		const options = { transcript: true, inFlightToolCallIds: new Set(["call-1"]) };
		const turn = buildSessionContext(entries, undefined, undefined, options).messages[1] as AssistantMessage;
		expect(turn.content).toEqual([toolCall("call-1")]);
	});

	it("always strips dangling toolCalls from the LLM context and drops the emptied turn", () => {
		expect(shape(buildSessionContext(entries).messages)).toEqual(["user:run it"]);
	});
});

describe("buildSessionContext failed replay tails", () => {
	it("terminates on cyclic parent links and includes each reachable message once", () => {
		const entries = [
			{ type: "message", id: "A", parentId: "B", timestamp, message: user("from A") },
			{ type: "message", id: "B", parentId: "A", timestamp, message: user("from B") },
		] as SessionEntry[];
		expect(shape(buildSessionContext(entries, "A").messages)).toEqual(["user:from B", "user:from A"]);
	});

	const text = (t: string) => [{ type: "text" as const, text: t }];
	const failedToolTurn = [user("go"), assistant("error", [toolCall("call-1")]), syntheticResult("call-1")];

	it.each([
		["omits a terminal aborted assistant", [user("go"), assistant("aborted", text("partial"))], ["user:go"]],
		["omits a terminal error assistant", [user("go"), assistant("error", text("rejected"))], ["user:go"]],
		[
			"omits an earlier aborted assistant before a later user",
			[user("first"), assistant("aborted", text("partial")), user("retry")],
			["user:first", "user:retry"],
		],
		[
			"keeps an aborted assistant followed by hidden interrupted-thinking continuity",
			[user("go"), assistant("aborted", text("partial")), continuity],
			["user:go", "assistant:aborted", "custom"],
		],
		["drops synthetic results paired with a dropped failed tool-call turn", failedToolTurn, ["user:go"]],
	])("normal context %s", (_label, items, expected) => {
		expect(shape(buildSessionContext(chain(...items)).messages)).toEqual(expected);
	});

	it("preserves failed turns verbatim in transcript mode", () => {
		const aborted = buildSessionContext(
			chain(user("go"), assistant("aborted", text("visible transcript error"))),
			undefined,
			undefined,
			transcript,
		).messages;
		expect(shape(aborted)).toEqual(["user:go", "assistant:aborted"]);
		expect((aborted[1] as AssistantMessage).content).toEqual(text("visible transcript error"));

		const failedTool = buildSessionContext(chain(...failedToolTurn), undefined, undefined, transcript).messages;
		expect(shape(failedTool)).toEqual(["user:go", "assistant:error", "toolResult"]);
	});

	// The screen finds a reply's block by the stored message object (`/btw` note placement, the in-place `/tree`
	// rewind), so a display transcript hands out each stored message itself, a failed, stopped or cut-off reply too.
	it("hands out each stored message itself in transcript mode", () => {
		const entries = chain(
			user("go"),
			assistant("error", text("rejected")),
			user("again"),
			assistant("aborted", text("partial")),
			user("more"),
			assistant("length", text("cut off")),
		);
		const messages = buildSessionContext(entries, undefined, undefined, { transcript: true }).messages;
		expect(messages).toHaveLength(entries.length);
		for (const [i, entry] of entries.entries()) {
			expect(messages[i]).toBe((entry as Extract<SessionEntry, { type: "message" }>).message);
		}
	});

	// Retry, bare Resume and drop find a failed, stopped or cut-off reply by its entry id even when a projection
	// changes its text. The stored message itself is never written to.
	it("hands out a failed, stopped or cut-off reply as a copy that knows its entry in model context", () => {
		const failed = assistant("error", text("rejected"));
		if (failed.role !== "assistant") throw new Error("Expected assistant");
		failed.continued = true;
		const entries = chain(
			user("go"),
			assistant("aborted", text("partial")),
			continuity,
			user("again"),
			failed,
			user("more"),
			assistant("length", text("cut off")),
			user("next"),
			assistant("stop", text("done")),
		);
		const stored = entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
		);

		const replies = buildSessionContext(entries).messages.filter(
			(message): message is PersistedAssistantMessage => message.role === "assistant",
		);

		expect(replies.map(reply => reply[kPersistedSessionEntryId])).toEqual(["e1", "e4", "e6", undefined]);
		expect(replies.map((reply, i) => reply === stored[i])).toEqual([false, false, false, true]);
		expect(replies.map(reply => reply.content)).toEqual(stored.map(message => message.content));
		for (const message of stored) expect(kPersistedSessionEntryId in message).toBe(false);
	});
});

describe("buildSessionContext continue reminders", () => {
	// Regression: after a native Anthropic compaction whose kept region starts
	// at a kept turn, the context notes go right after that turn, in front of
	// its continue reminder, and the rebuild then dropped the reminder as if it
	// followed no kept turn: the model read the continuation without the
	// reminder it read live.
	it("keeps a kept turn's reminder when the context notes sit between them", () => {
		const text = (t: string) => [{ type: "text" as const, text: t }];
		// `continued` is the literal `true` (`AssistantMessage.continued?: true`); a widened boolean is no message.
		const keptTurn = {
			...(assistant("error", text("Here is the first part")) as AssistantMessage),
			continued: true as const,
		};
		const entries = chain(
			user("answer in two parts"),
			{
				entry: {
					type: "custom",
					customType: CONTEXT_NOTES_ENTRY_TYPE,
					data: { version: 1, text: "Keep the rollback plan." },
				},
			},
			keptTurn,
			{
				entry: {
					type: "custom_message",
					customType: CONTINUE_REMINDER_MESSAGE_TYPE,
					content: "Continue exactly where it stopped.",
					display: false,
					attribution: "agent",
				},
			},
			assistant("stop", text(", and here is the rest.")),
			{
				entry: {
					type: "compaction",
					summary: "Native summary",
					// The kept turn, e2.
					firstKeptEntryId: "e2",
					tokensBefore: 100,
					preserveData: {
						anthropicCompaction: { provider: "anthropic", content: "Native summary", signature: "sig" },
					},
				},
			},
			user("and then?"),
		);

		const context = buildSessionContext(entries);

		expect(
			context.messages.map(message => (message.role === "custom" ? `custom:${message.customType}` : message.role)),
		).toEqual([
			"compactionSummary",
			"assistant",
			`custom:${CONTEXT_NOTES_ENTRY_TYPE}`,
			`custom:${CONTINUE_REMINDER_MESSAGE_TYPE}`,
			"assistant",
			"user",
		]);
	});
});
