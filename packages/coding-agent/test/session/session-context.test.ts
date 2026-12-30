import type { ReadonlyAgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ReadonlyValue } from "@oh-my-pi/pi-utils/readonly-value";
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
	CONTINUE_REMINDER_MESSAGE_TYPE,
	type StrippedToolCallsMarker,
} from "../../src/session/session-context";
import type { SessionEntry, SessionMessageEntry } from "../../src/session/session-entries";

const timestamp = "2026-07-09T00:00:00.000Z";

const compactedEntries = [
	{
		type: "message",
		id: "m1",
		parentId: null,
		timestamp,
		message: { role: "user", content: [{ type: "text", text: "before compaction" }], timestamp: 1 },
	},
	{
		type: "compaction",
		id: "c1",
		parentId: "m1",
		timestamp,
		summary: "summary",
		firstKeptEntryId: "m1",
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
	{
		type: "message",
		id: "m2",
		parentId: "c1",
		timestamp,
		message: { role: "user", content: [{ type: "text", text: "after compaction" }], timestamp: 2 },
	},
] satisfies SessionEntry[];

function compactionSummary(messages: readonly ReadonlyAgentMessage[]): ReadonlyValue<CompactionSummaryMessage> {
	const summary = messages.find(
		(message): message is ReadonlyValue<CompactionSummaryMessage> => message.role === "compactionSummary",
	);
	if (!summary) throw new Error("Expected a compaction summary message");
	return summary;
}

describe("transcript entry identities", () => {
	it("maps full and collapsed display messages to their source entries", () => {
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "old",
				parentId: null,
				timestamp,
				message: { role: "user", content: "older", timestamp: 0 },
			},
			{ ...compactedEntries[0], parentId: "old" },
			...compactedEntries.slice(1),
		];
		const full = buildSessionContext(entries, undefined, undefined, {
			transcript: true,
			includeTranscriptEntryIds: true,
		});
		const collapsed = buildSessionContext(entries, undefined, undefined, {
			transcript: true,
			collapseCompactedHistory: true,
			includeTranscriptEntryIds: true,
		});
		expect(full.messageEntryIds).toEqual(["old", "m1", "c1", "m2"]);
		expect(collapsed.messageEntryIds).toEqual(["m1", "c1", "m2"]);
	});

	it("renders an older divider inside the kept region where the full transcript does", () => {
		const user = (id: string, parentId: string | null, text: string, at: number): SessionEntry => ({
			type: "message",
			id,
			parentId,
			timestamp,
			message: { role: "user", content: text, timestamp: at },
		});
		const compaction = (id: string, parentId: string, firstKeptEntryId: string): SessionEntry => ({
			type: "compaction",
			id,
			parentId,
			timestamp,
			summary: `summary ${id}`,
			firstKeptEntryId,
			tokensBefore: 100,
		});
		// The second compaction keeps an entry from before the first one.
		const entries: SessionEntry[] = [
			user("older", null, "older", 0),
			user("kept", "older", "kept", 1),
			compaction("c1", "kept", "kept"),
			user("later", "c1", "later", 2),
			compaction("c2", "later", "kept"),
			user("after", "c2", "after", 3),
		];
		const full = buildSessionContext(entries, undefined, undefined, {
			transcript: true,
			includeTranscriptEntryIds: true,
		});
		const tail = buildSessionContext(entries, undefined, undefined, {
			transcript: true,
			collapseCompactedHistory: true,
			includeTranscriptEntryIds: true,
			keptCompactionDividers: true,
		});
		expect(full.messageEntryIds).toEqual(["older", "kept", "c1", "later", "c2", "after"]);
		// The stored history before the tail and the tail join into the full transcript.
		const first = tail.messageEntryIds?.[0];
		expect(tail.messageEntryIds).toEqual(full.messageEntryIds?.slice(full.messageEntryIds.indexOf(first!)));
		expect(tail.messages.map(message => message.role)).toEqual(
			full.messages.slice(full.messages.length - tail.messages.length).map(message => message.role),
		);
	});
});

describe("buildSessionContext snapcompact archives", () => {
	it("omits snapcompact archive blocks from collapsed transcript summaries", () => {
		const context = buildSessionContext(compactedEntries, undefined, undefined, {
			transcript: true,
			collapseCompactedHistory: true,
		});

		const summary = compactionSummary(context.messages);

		expect(summary.images).toBeUndefined();
		expect(summary.blocks).toBeUndefined();
	});

	it("keeps snapcompact archive blocks in full transcript summaries", () => {
		const context = buildSessionContext(compactedEntries, undefined, undefined, { transcript: true });

		const summary = compactionSummary(context.messages);

		expect(summary.images?.map(image => image.data)).toEqual(["base64-frame"]);
		expect(summary.blocks?.map(block => block.type)).toEqual(["text", "image", "text"]);
	});

	it("keeps snapcompact archive blocks in provider context summaries", () => {
		const context = buildSessionContext(compactedEntries);

		const summary = compactionSummary(context.messages);

		expect(summary.images?.map(image => image.data)).toEqual(["base64-frame"]);
		expect(summary.blocks?.map(block => block.type)).toEqual(["text", "image", "text"]);
	});
});

// A turn whose tool is still executing at rebuild time: the assistant message
// (with its toolCall) is persisted at message_end, the toolResult is not.
const danglingToolCallEntries = [
	{
		type: "message",
		id: "m1",
		parentId: null,
		timestamp,
		message: { role: "user", content: [{ type: "text", text: "run it" }], timestamp: 1 },
	},
	{
		type: "message",
		id: "m2",
		parentId: "m1",
		timestamp,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 60" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		},
	},
] satisfies SessionEntry[];

function danglingCallIds(messages: readonly ReadonlyAgentMessage[]): string[] {
	const ids: string[] = [];
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall") ids.push(block.id);
		}
	}
	return ids;
}

describe("buildSessionContext dangling toolCalls", () => {
	it("strips a dangling toolCall from the transcript but keeps the turn with a stripped marker", () => {
		const context = buildSessionContext(danglingToolCallEntries, undefined, undefined, { transcript: true });

		expect(danglingCallIds(context.messages)).toEqual([]);
		// The turn survives (even content-less) carrying the marker so the TUI
		// renders a placeholder row instead of silently erasing the activity.
		const assistant = context.messages.find(message => message.role === "assistant");
		expect(assistant).toBeDefined();
		expect(assistant?.content).toEqual([]);
		expect((assistant as AgentMessage & StrippedToolCallsMarker).strippedToolCalls).toBe(1);
	});

	it("keeps an in-flight toolCall in the transcript", () => {
		const context = buildSessionContext(danglingToolCallEntries, undefined, undefined, {
			transcript: true,
			inFlightToolCallIds: new Set(["call-1"]),
		});

		expect(danglingCallIds(context.messages)).toEqual(["call-1"]);
	});

	it("always strips dangling toolCalls from the LLM context and drops the emptied turn", () => {
		const context = buildSessionContext(danglingToolCallEntries);

		expect(danglingCallIds(context.messages)).toEqual([]);
		expect(context.messages.some(message => message.role === "assistant")).toBe(false);
	});
});

const assistantUsage: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function userEntry(id: string, parentId: string | null, content: string, messageTimestamp: number): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", content, timestamp: messageTimestamp } as AgentMessage,
	};
}

function assistantEntry(
	id: string,
	parentId: string | null,
	stopReason: AssistantMessage["stopReason"],
	text: string,
	messageTimestamp: number,
): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: assistantUsage,
			stopReason,
			timestamp: messageTimestamp,
		} satisfies AssistantMessage,
	};
}

function toolCallAssistantEntry(
	id: string,
	parentId: string | null,
	stopReason: AssistantMessage["stopReason"],
	toolCallId: string,
	messageTimestamp: number,
): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: toolCallId, name: "write", arguments: { path: "plan.md", content: "x" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: assistantUsage,
			stopReason,
			timestamp: messageTimestamp,
		} satisfies AssistantMessage,
	};
}

function syntheticToolResultEntry(
	id: string,
	parentId: string | null,
	toolCallId: string,
	messageTimestamp: number,
): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "write",
			content: [
				{ type: "text", text: "Tool call was not executed because the provider stream ended with an error." },
			],
			details: { __synthetic: true, source: "assistant_stop_error", executed: false },
			isError: true,
			timestamp: messageTimestamp,
		} as AgentMessage,
	};
}

function hiddenContinuityEntry(id: string, parentId: string | null): SessionEntry {
	return {
		type: "custom_message",
		id,
		parentId,
		timestamp,
		customType: INTERRUPTED_THINKING_MESSAGE_TYPE,
		content: "preserved interrupted thinking",
		display: false,
		attribution: "agent",
	};
}

function expectUserTail(messages: readonly ReadonlyAgentMessage[], content: string): void {
	const tail = messages.at(-1);
	expect(tail?.role).toBe("user");
	if (tail?.role !== "user") {
		throw new Error(`Expected user tail, received ${tail?.role ?? "none"}`);
	}
	expect(tail.content).toBe(content);
}

describe("buildSessionContext failed replay tails", () => {
	it("terminates on cyclic parent links and includes each reachable message once", () => {
		const entries = [userEntry("A", "B", "from A", 1), userEntry("B", "A", "from B", 2)];

		const context = buildSessionContext(entries, "A");

		expect(context.messages.map(message => (message.role === "user" ? message.content : message.role))).toEqual([
			"from B",
			"from A",
		]);
	});

	it("omits a terminal aborted assistant from normal context", () => {
		const context = buildSessionContext([
			userEntry("user", null, "continue", 1),
			assistantEntry("assistant", "user", "aborted", "partial unsafe replay", 2),
		]);

		expect(context.messages.some(message => message.role === "assistant")).toBe(false);
		expectUserTail(context.messages, "continue");
	});

	it("omits an earlier aborted assistant before a later user from normal context", () => {
		const context = buildSessionContext([
			userEntry("user-1", null, "first prompt", 1),
			assistantEntry("assistant", "user-1", "aborted", "partial unsafe replay", 2),
			userEntry("user-2", "assistant", "retry", 3),
		]);

		expect(context.messages.some(message => message.role === "assistant")).toBe(false);
		expectUserTail(context.messages, "retry");
	});

	it("preserves a terminal aborted assistant in transcript mode", () => {
		const context = buildSessionContext(
			[
				userEntry("user", null, "continue", 1),
				assistantEntry("assistant", "user", "aborted", "visible transcript error", 2),
			],
			undefined,
			undefined,
			{ transcript: true },
		);

		const assistant = context.messages.find(message => message.role === "assistant");
		expect(assistant?.role).toBe("assistant");
		if (assistant?.role !== "assistant") {
			throw new Error(`Expected transcript assistant, received ${assistant?.role ?? "none"}`);
		}
		expect(assistant.stopReason).toBe("aborted");
		expect(assistant.content).toEqual([{ type: "text", text: "visible transcript error" }]);
	});

	it("omits a terminal error assistant from normal context", () => {
		const context = buildSessionContext([
			userEntry("user", null, "retry with smaller input", 1),
			assistantEntry("assistant", "user", "error", "provider rejected the request", 2),
		]);

		expect(context.messages.some(message => message.role === "assistant")).toBe(false);
		expectUserTail(context.messages, "retry with smaller input");
	});

	it("keeps an aborted assistant when hidden interrupted-thinking continuity follows it", () => {
		const context = buildSessionContext([
			userEntry("user", null, "keep reasoning continuity", 1),
			assistantEntry("assistant", "user", "aborted", "partial answer before interrupt", 2),
			hiddenContinuityEntry("continuity", "assistant"),
		]);

		const assistant = context.messages.find(message => message.role === "assistant");
		expect(assistant?.role).toBe("assistant");
		if (assistant?.role !== "assistant") {
			throw new Error(`Expected assistant before continuity, received ${assistant?.role ?? "none"}`);
		}
		expect(assistant.stopReason).toBe("aborted");
		expect(context.messages.at(-1)?.role).toBe("custom");
	});

	it("drops synthetic tool results paired with a dropped failed tool-call turn", () => {
		const context = buildSessionContext([
			userEntry("user", null, "write the plan", 1),
			toolCallAssistantEntry("assistant", "user", "error", "call-1", 2),
			syntheticToolResultEntry("result", "assistant", "call-1", 3),
		]);

		expect(context.messages.map(message => message.role)).toEqual(["user"]);
		expectUserTail(context.messages, "write the plan");
	});

	it("keeps the failed tool-call turn and its result in transcript mode", () => {
		const context = buildSessionContext(
			[
				userEntry("user", null, "write the plan", 1),
				toolCallAssistantEntry("assistant", "user", "error", "call-1", 2),
				syntheticToolResultEntry("result", "assistant", "call-1", 3),
			],
			undefined,
			undefined,
			{ transcript: true },
		);

		expect(context.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
	});

	// The screen finds a reply's block by the stored message object (`/btw` note placement, the in-place `/tree`
	// rewind), so a display transcript hands out each stored message itself, a failed, stopped or cut-off reply too.
	it("hands out each stored message itself in transcript mode", () => {
		const entries = [
			userEntry("user-1", null, "go", 1),
			assistantEntry("error", "user-1", "error", "rejected", 2),
			userEntry("user-2", "error", "again", 3),
			assistantEntry("aborted", "user-2", "aborted", "partial", 4),
			userEntry("user-3", "aborted", "more", 5),
			assistantEntry("length", "user-3", "length", "cut off", 6),
		];
		const messages = buildSessionContext(entries, undefined, undefined, { transcript: true }).messages;
		expect(messages).toHaveLength(entries.length);
		for (const [i, entry] of entries.entries()) {
			expect(messages[i]).toBe((entry as Extract<SessionEntry, { type: "message" }>).message);
		}
	});

	// Retry, a bare Resume and a drop find a failed, stopped or cut-off reply's entry by the id its copy carries: the
	// text they hold can differ from the stored text (unmasked secrets). The stored message itself is never written to.
	it("hands out a failed, stopped or cut-off reply as a copy that knows its entry in model context", () => {
		const failed = assistantEntry("error", "user-2", "error", "rejected", 4);
		if (failed.type !== "message" || failed.message.role !== "assistant") throw new Error("Expected assistant");
		failed.message.continued = true;
		const entries = [
			userEntry("user-1", null, "go", 1),
			assistantEntry("aborted", "user-1", "aborted", "partial", 2),
			hiddenContinuityEntry("continuity", "aborted"),
			userEntry("user-2", "continuity", "again", 3),
			failed,
			userEntry("user-3", "error", "more", 5),
			assistantEntry("length", "user-3", "length", "cut off", 6),
			userEntry("user-4", "length", "next", 7),
			assistantEntry("stop", "user-4", "stop", "done", 8),
		];
		const stored = entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
		);

		const replies = buildSessionContext(entries).messages.filter(
			(message): message is PersistedAssistantMessage => message.role === "assistant",
		);

		expect(replies.map(reply => reply[kPersistedSessionEntryId])).toEqual(["aborted", "error", "length", undefined]);
		expect(replies.map((reply, i) => reply === stored[i])).toEqual([false, false, false, true]);
		expect<unknown>(replies.map(reply => reply.content)).toEqual(stored.map(message => message.content));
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
		const keptTurn = assistantEntry("kept", "notes", "error", "Here is the first part", 2);
		if (keptTurn.type !== "message" || keptTurn.message.role !== "assistant") throw new Error("Expected assistant");
		keptTurn.message.continued = true;
		const entries: SessionEntry[] = [
			userEntry("user", null, "answer in two parts", 1),
			{
				type: "custom",
				customType: CONTEXT_NOTES_ENTRY_TYPE,
				data: { version: 1, text: "Keep the rollback plan." },
				id: "notes",
				parentId: "user",
				timestamp,
			},
			keptTurn,
			{
				type: "custom_message",
				id: "reminder",
				parentId: "kept",
				timestamp,
				customType: CONTINUE_REMINDER_MESSAGE_TYPE,
				content: "Continue exactly where it stopped.",
				display: false,
				attribution: "agent",
			},
			assistantEntry("continuation", "reminder", "stop", ", and here is the rest.", 3),
			{
				type: "compaction",
				id: "compaction",
				parentId: "continuation",
				timestamp,
				summary: "Native summary",
				firstKeptEntryId: "kept",
				tokensBefore: 100,
				preserveData: {
					anthropicCompaction: { provider: "anthropic", content: "Native summary", signature: "sig" },
				},
			},
			userEntry("next", "compaction", "and then?", 4),
		];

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
