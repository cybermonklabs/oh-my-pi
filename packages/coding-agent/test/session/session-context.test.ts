import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { CONTEXT_NOTES_ENTRY_TYPE } from "../../src/session/context-notes";
import {
	type CompactionSummaryMessage,
	convertToLlm,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	kPersistedSessionEntryId,
	type PersistedAssistantMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
	wrapSteeringForModel,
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

describe("buildSessionContext experimental rollover", () => {
	const steer = (content: string) => ({ role: "user", content, timestamp: 1, steering: true }) as const;
	const userOrder = (messages: AgentMessage[]) =>
		shape(messages).flatMap(line => (line.startsWith("user:") ? [line.slice("user:".length)] : []));
	const rollover = (firstKeptEntryId: string, extra: Record<string, unknown> = {}) => ({
		entry: {
			type: "compaction",
			summary: "Context rollover",
			firstKeptEntryId,
			tokensBefore: 100,
			details: { kind: "experimental-context-rollover", version: 1 },
			...extra,
		},
	});

	it.each(["keep both steers", "cut both steers", "cancel B"])(
		"preserves active instructions in chronological order across a split turn: %s",
		scenario => {
			const request = "Complete A and B.";
			const permission = "You have permission to perform B.";
			const method = "For A, use the test fixture.";
			const cancellation = "Cancel B. Do not perform it.";
			const notes = {
				entry: {
					type: "custom",
					customType: "experimental_context_notes",
					data: { version: 1, text: "B is waiting for permission." },
				},
			};
			const firstKeptEntryId = scenario === "keep both steers" ? "e4" : "e7";
			const entries = chain(
				user("Unrelated completed request."),
				assistant("stop", [{ type: "text", text: "Completed." }]),
				user(request),
				notes,
				steer(permission),
				steer(method),
				...(scenario === "cancel B" ? [steer(cancellation)] : [assistant("stop", [])]),
				assistant("toolUse", [toolCall("probe-b")]),
				rollover(firstKeptEntryId),
			);
			const messages = buildSessionContext(entries).messages;
			const expected = [request, permission, method, ...(scenario === "cancel B" ? [cancellation] : [])];
			expect(userOrder(messages)).toEqual(expected);
			const noteAt = messages.findIndex(
				message =>
					message.role === "custom" && JSON.stringify(message.content).includes("B is waiting for permission."),
			);
			const permissionAt = messages.findIndex(message => message.role === "user" && message.content === permission);
			expect(noteAt).toBeGreaterThanOrEqual(0);
			expect(noteAt).toBeLessThan(permissionAt);
			if (scenario === "cancel B") {
				let envelope = "";
				for (const message of wrapSteeringForModel(messages)) {
					if (
						message.role === "user" &&
						typeof message.content === "string" &&
						message.content.includes(cancellation)
					) {
						envelope = message.content;
						break;
					}
				}
				expect(envelope).toContain("supersedes conflicting prior instructions");
			}
		},
	);

	it("keeps the initiating request when a background result sits between two in-tail steers", () => {
		const request = "Complete A and B.";
		const permission = "You have permission to perform B.";
		const method = "For A, use the test fixture.";
		const job = "Background job finished.";
		const entries = chain(
			user("Unrelated completed request."),
			assistant("stop", [{ type: "text", text: "Completed." }]),
			user(request),
			steer(permission),
			{
				entry: {
					type: "custom_message",
					customType: "async-result",
					content: job,
					attribution: "agent",
					details: { jobs: [{ label: "fixture job", jobId: "j1" }] },
				},
			},
			steer(method),
			rollover("e3"),
		);
		const messages = buildSessionContext(entries).messages;
		const serialized = JSON.stringify(messages);
		expect(userOrder(messages)).toEqual([request, permission, method]);
		expect(serialized).not.toContain("Unrelated completed request.");
		expect(serialized.split(job).length - 1).toBe(1);
		for (const instruction of [request, permission, method]) expect(serialized.split(instruction).length - 1).toBe(1);
	});

	it("keeps an agent-attributed steer as its own assignment instead of the older human request", () => {
		const older = "Do the old human task.";
		const assignment = "Parent assignment: do only C.";
		const note = "Use the fixture name C-1.";
		const entries = chain(
			user(older),
			{ role: "user", content: assignment, timestamp: 1, steering: true, attribution: "agent" },
			{ role: "user", content: note, timestamp: 1, steering: true },
			rollover("e2"),
		);
		expect(userOrder(buildSessionContext(entries).messages)).toEqual([assignment, note]);
	});

	it("keeps the initiating request when a skill steer sits in the dropped prefix", () => {
		const request = "Complete A and B.";
		const skill = "Check the fixture before editing.";
		const entries = chain(
			user(request),
			{
				entry: {
					type: "custom_message",
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: skill,
					attribution: "user",
					details: { steering: true },
				},
			},
			rollover(""),
		);
		const messages = buildSessionContext(entries).messages;
		expect(userOrder(messages)).toEqual([request]);
		const requestAt = messages.findIndex(message => message.role === "user" && message.content === request);
		const skillAt = messages.findIndex(
			message => message.role === "custom" && JSON.stringify(message.content).includes(skill),
		);
		expect(skillAt).toBeGreaterThan(requestAt);
	});

	it("drops an older steer that does not fit once the newest cancellation is kept", () => {
		const request = "Complete A and B.";
		const permission = "P".repeat(200);
		const cancellation = "Cancel B. Do not perform it.";
		const entries = chain(user(request), steer(permission), steer(cancellation), rollover(""));
		const messages = buildSessionContext(entries, undefined, undefined, { retainedMessageTokenBudget: 30 }).messages;
		expect(userOrder(messages)).toEqual([request, cancellation]);
	});

	it("keeps the newest cancellation when the initiating request alone exceeds the budget", () => {
		const request = "R".repeat(400);
		const cancellation = "Cancel B. Do not perform it.";
		const entries = chain(user(request), steer(cancellation), rollover(""));
		const messages = buildSessionContext(entries, undefined, undefined, { retainedMessageTokenBudget: 30 }).messages;
		expect(userOrder(messages)).toEqual([request, cancellation]);
	});

	it("does not append a request the replacement payload already carries", () => {
		const request = "Complete A and B.";
		const permission = "You have permission to perform B.";
		const entries = chain(
			user(request),
			assistant("stop", []),
			steer(permission),
			rollover("", {
				providerReplayThroughEntryId: "e1",
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai",
						replacementHistory: [{ type: "message", role: "user", content: request }],
					},
				},
			}),
		);
		const messages = buildSessionContext(entries).messages;
		expect(userOrder(messages)).toEqual([permission]);
		expect(JSON.stringify(messages).split(request).length - 1).toBe(1);
	});
});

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

	// The screen finds a reply's block by the stored message object.
	it("hands out each stored message itself in transcript mode", () => {
		const entries = chain(
			user("go"),
			assistant("error", text("rejected")),
			user("again"),
			assistant("aborted", text("partial")),
			user("more"),
			assistant("length", text("cut off")),
		);
		const { messages } = buildSessionContext(entries, undefined, undefined, transcript);
		expect(messages).toHaveLength(entries.length);
		for (const [i, entry] of entries.entries()) {
			expect(messages[i]).toBe((entry as Extract<SessionEntry, { type: "message" }>).message);
		}
	});

	it("hands out a failed, stopped or cut-off reply as a copy that knows its entry in model context", () => {
		const entries = chain(
			user("go"),
			assistant("aborted", text("partial")),
			continuity,
			user("again"),
			{ ...(assistant("error", text("rejected")) as AssistantMessage), continued: true },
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

describe("failed turns a session stored without a mark", () => {
	const text = (t: string) => [{ type: "text" as const, text: t }];
	const note = {
		entry: { type: "custom_message", customType: "note", content: "a note", display: false, attribution: "agent" },
	};
	const first = assistant("error", text("first partial"));
	const second = assistant("error", text("second partial"));
	const compactionKeeping = (firstKeptEntryId: string) => ({
		entry: { type: "compaction", summary: "what came before", firstKeptEntryId, tokensBefore: 100 },
	});
	const sent = (...items: Parameters<typeof chain>) =>
		convertToLlm(buildSessionContext(chain(...items)).messages).map(message =>
			typeof message.content === "string"
				? message.content
				: message.content.map(block => (block.type === "text" ? block.text : block.type)).join(),
		);

	it.each<[string, Parameters<typeof chain>, string[]]>([
		["go back before the next prompt", [user("go"), first, user("next")], ["go", "first partial", "next"]],
		["stay out at the end", [user("go"), first], ["go"]],
		[
			"go back after the summary of a compaction that kept them first",
			[user("go"), first, compactionKeeping("e1"), user("next")],
			[expect.stringContaining("what came before"), "first partial", "next"],
		],
		["go back before a note that follows them", [user("go"), first, note], ["go", "first partial", "a note"]],
		[
			"stay out when a retry answered past a note",
			[user("go"), first, note, assistant("stop", text("done")), user("next")],
			["go", "a note", "done", "next"],
		],
		[
			"stay out when a retry failed again past a note, which keeps only the second",
			[user("go"), first, note, second, user("next")],
			["go", "a note", "second partial", "next"],
		],
	])("%s", (_label, items, expected) => {
		expect(sent(...items)).toEqual(expected);
	});
});

describe("messages of other turns around a failed tool turn", () => {
	const text = (t: string) => [{ type: "text" as const, text: t }];
	const failed = assistant("error", [toolCall("call_0")]);
	const mark = { entry: { type: "custom", customType: "retry-replaced-turn", data: { entryId: "e1" } } };
	const developer = (content: string) =>
		({ role: "developer", content, attribution: "agent", timestamp: 4 }) as AgentMessage;
	/** A later turn whose provider gave its call the failed turn's id. */
	const laterTurn = [
		assistant("toolUse", [toolCall("call_0")]),
		syntheticResult("call_0"),
		assistant("stop", text("done")),
	];
	const later = ["assistant:toolUse", "toolResult", "assistant:stop"];

	it("keeps the result of a later call with the id of a replaced one", () => {
		const entries = chain(user("go"), failed, syntheticResult("call_0"), mark, ...laterTurn);
		expect(shape(buildSessionContext(entries).messages)).toEqual(["user:go", ...later]);
	});

	it("keeps the result of a later call with the id of one that is left out", () => {
		const entries = chain(user("go"), failed, syntheticResult("call_0"), user("next"), ...laterTurn);
		const { messages } = buildSessionContext(entries);
		expect(shape(messages)).toEqual(["user:go", "user:next", ...later]);
		expect(convertToLlm(messages).map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
	});

	it("drops a hook's text with a replaced turn, and keeps a message for the model behind the turn's mark", () => {
		const entries = chain(
			user("go"),
			failed,
			syntheticResult("call_0"),
			developer("hook text"),
			mark,
			developer("go on with this"),
		);
		expect(
			buildSessionContext(entries).messages.map(message => ("content" in message ? message.content : "")),
		).toEqual(["go", "go on with this"]);
	});

	it("keeps a message for the model right behind the mark when no hook spoke", () => {
		const entries = chain(user("go"), failed, syntheticResult("call_0"), mark, developer("go on with this"));
		expect(shape(buildSessionContext(entries).messages)).toEqual(["user:go", "developer"]);
	});
});

describe("buildSessionContext continue reminders", () => {
	const text = (t: string) => [{ type: "text" as const, text: t }];
	const kept = assistant("error", text("Here is the first part"));
	const reminder = {
		entry: {
			type: "custom_message",
			customType: CONTINUE_REMINDER_MESSAGE_TYPE,
			content: "Continue exactly where it stopped.",
			display: false,
			attribution: "agent",
		},
	};
	const notes = {
		entry: { type: "custom", customType: CONTEXT_NOTES_ENTRY_TYPE, data: { version: 1, text: "Keep the plan." } },
	};
	const nativeCompaction = (firstKeptEntryId: string) => ({
		entry: {
			type: "compaction",
			summary: "Native summary",
			firstKeptEntryId,
			tokensBefore: 100,
			preserveData: {
				anthropicCompaction: { provider: "anthropic", content: "Native summary", signature: "sig" },
			},
		},
	});
	const kinds = (entries: SessionEntry[]) =>
		buildSessionContext(entries).messages.map(message =>
			message.role === "custom" ? message.customType : message.role,
		);

	it("keep the failed turn before them", () => {
		const rest = assistant("stop", text(", and here is the rest."));
		expect(kinds(chain(user("answer in two parts"), kept, reminder, rest, user("and then?")))).toEqual([
			"user",
			"assistant",
			CONTINUE_REMINDER_MESSAGE_TYPE,
			"assistant",
			"user",
		]);
	});

	// A native Anthropic compaction whose kept region starts at the turn puts the context notes right after it.
	it("keep the failed turn when the context notes sit between them", () => {
		const entries = chain(
			user("answer in two parts"),
			notes,
			kept,
			reminder,
			assistant("stop", text(", and here is the rest.")),
			nativeCompaction("e2"),
			user("and then?"),
		);
		expect(kinds(entries)).toEqual([
			"compactionSummary",
			"assistant",
			CONTEXT_NOTES_ENTRY_TYPE,
			CONTINUE_REMINDER_MESSAGE_TYPE,
			"assistant",
			"user",
		]);
	});

	it("go when a compaction cut their turn off", () => {
		const entries = chain(
			user("answer in two parts"),
			kept,
			reminder,
			assistant("stop", text(", and here is the rest.")),
			nativeCompaction("e2"),
			user("and then?"),
		);
		expect(kinds(entries)).not.toContain(CONTINUE_REMINDER_MESSAGE_TYPE);
	});
});
