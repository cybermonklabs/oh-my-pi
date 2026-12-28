/**
 * A rate limit cuts a turn off after its text; turn recovery keeps the turn in context, with its tool call and result
 * when it made one, and continues it with a reminder. Another writer patches a compaction's `preserveData` while the
 * continuation waits: a patch that changes the replay makes the live messages the replay a reload builds, which leaves
 * the kept turn and its reminder out until the continuation succeeds. The continuation's request still carries the
 * partial reply, each tool call with its result, and the reminder, as a run without the patch does. A patch of the
 * no-reasoning variant stored beside an archive alone changes no replay: the live messages are not built again. A
 * variant that does not show which summary it was built from is dropped when it is taken in.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toEntryPatchData } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	COMPLETE_TOOL_CALL_FRAMES,
	CONTINUED_ANSWER,
	conversation,
	FIRST_TEXT,
	MESSAGE_START_FRAME,
	PRIMARY,
	PROVIDER,
	RATE_LIMIT_FRAME,
	TEXT_FRAMES,
	TOOL_CALL_ID,
	useKeptTurnSessions,
} from "../helpers/kept-turn-session";

const primary = getBundledModel(PROVIDER, PRIMARY)!;

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: primary.api,
		provider: primary.provider,
		model: primary.id,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** Each tool call `id` and each result for it the request holds, in order. */
function callAndResultsOf(messages: readonly Message[], id: string): string[] {
	return messages.flatMap(message => {
		if (message.role === "assistant") {
			return message.content.flatMap(block => (block.type === "toolCall" && block.id === id ? ["call"] : []));
		}
		return message.role === "toolResult" && message.toolCallId === id ? ["result"] : [];
	});
}

const CUT_AFTER_TEXT = MESSAGE_START_FRAME + TEXT_FRAMES + RATE_LIMIT_FRAME;
const CUT_AFTER_CALL = MESSAGE_START_FRAME + TEXT_FRAMES + COMPLETE_TOOL_CALL_FRAMES + RATE_LIMIT_FRAME;

function anthropicNative(signature: string): Record<string, unknown> {
	return { anthropicCompaction: { provider: "anthropic", content: "MARK_SUMMARY", signature } };
}

const ARCHIVE_TEXT = "¶ai: MARK_ARCHIVE";
/** A text-only archive: the source a no-reasoning variant stored beside it must describe. */
const ARCHIVE = { frames: [], totalChars: ARCHIVE_TEXT.length, truncatedChars: 0, text: ARCHIVE_TEXT };
const VARIANT_TEXT = snapcompact.archiveTextWithoutThinking(ARCHIVE);
/** A no-reasoning variant of {@link ARCHIVE} under the summary `MARK_SUMMARY`, with the rendered part it was built from. */
const VARIANT = {
	renderedSummary: "MARK_VARIANT",
	summary: snapcompact.viewSummary("MARK_SUMMARY", "MARK_VARIANT", true),
	archive: {
		frames: [],
		totalChars: VARIANT_TEXT.length,
		truncatedChars: 0,
		text: VARIANT_TEXT,
		textHead: VARIANT_TEXT,
	},
};

/** The archive's slot, with `withoutThinking` beside it when given; a new object each call. */
function archiveSlot(withoutThinking?: Record<string, unknown>): Record<string, unknown> {
	return structuredClone({
		[snapcompact.PRESERVE_KEY]: { ...ARCHIVE, ...(withoutThinking ? { withoutThinking } : {}) },
	});
}

describe("a patch of a compaction's replay taken in while a kept turn waits for its continuation", () => {
	const sessions = useKeptTurnSessions();

	/**
	 * A session with a compaction holding `preserveData` that keeps a turn on, whose prompt the primary answers with
	 * `first` and then the continuation. With `patched`, a writer that takes no lease sets the compaction's
	 * `preserveData` to it while the continuation waits out the rate limit.
	 */
	async function run(
		first: string,
		preserveData: Record<string, unknown>,
		patched?: Record<string, unknown>,
	): Promise<{
		requests: Message[][];
		sessionManager: SessionManager;
		compactionId: string;
		summaries: [AgentMessage | undefined, AgentMessage | undefined];
	}> {
		const from = sessions.requestMessages.length;
		sessions.answers = [{ stream: first }, { stream: CONTINUED_ANSWER }];
		const sessionManager = sessions.createSessionManager();
		sessionManager.appendMessage({ role: "user", content: "MARK_OLD_PROMPT", timestamp: Date.now() });
		sessionManager.appendMessage(reply("MARK_OLD_REPLY"));
		const keptId = sessionManager.appendMessage({ role: "user", content: "MARK_KEPT_PROMPT", timestamp: Date.now() });
		sessionManager.appendMessage(reply("MARK_KEPT_REPLY"));
		const compactionId = sessionManager.appendCompaction("MARK_SUMMARY", "Earlier work.", keptId, 1000, {
			preserveData,
		});
		await sessionManager.flush();
		const session = await sessions.startSession(sessionManager, {
			messages: sessionManager.buildSessionContext().messages,
		});
		const summaryBefore = session.messages.find(message => message.role === "compactionSummary");
		if (patched) {
			const wait = sessions.schedulerWait.getMockImplementation()!;
			let committed = false;
			sessions.schedulerWait.mockImplementation(async (...args) => {
				if (!committed) {
					committed = true;
					const file = sessionManager.getSessionFile()!;
					const text = fs.readFileSync(file, "utf8");
					const record = {
						type: "custom",
						customType: "entry_patch",
						data: toEntryPatchData([{ entryId: compactionId, entry: { preserveData: patched } }]),
						id: `foreign-${crypto.randomUUID().slice(0, 8)}`,
						parentId: JSON.parse(text.trimEnd().split("\n").at(-1)!).id,
						timestamp: new Date().toISOString(),
					};
					fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
				}
				return wait(...args);
			});
		}

		await session.prompt("Answer in two parts");
		await session.waitForIdle();

		const summaryAfter = session.messages.find(message => message.role === "compactionSummary");
		return {
			requests: sessions.requestMessages.slice(from) as unknown as Message[][],
			sessionManager,
			compactionId,
			summaries: [summaryBefore, summaryAfter],
		};
	}

	/** The `preserveData` `sessionManager` holds for `compactionId`. */
	function preserveDataOf(sessionManager: SessionManager, compactionId: string): unknown {
		const entry = sessionManager.getEntry(compactionId);
		return entry?.type === "compaction" ? entry.preserveData : undefined;
	}

	it.each([
		{ turn: "a turn cut off after its text", first: CUT_AFTER_TEXT },
		{ turn: "a turn cut off after a complete tool call", first: CUT_AFTER_CALL },
	])(
		"continues $turn from its partial reply and reminder after a patch of the compaction's replay",
		async ({ first }) => {
			const control = await run(first, { probe: "before" });
			const patched = await run(first, { probe: "before" }, { probe: "after" });

			const continuation = patched.requests[1] ?? [];
			const controlContinuation = control.requests[1] ?? [];
			const reminderOf = (messages: readonly Message[]) => messages.some(message => message.role === "developer");
			// A turn cut off after its text is continued with a reminder; one whose tool calls all have results
			// continues from them.
			if (first === CUT_AFTER_TEXT) expect(reminderOf(controlContinuation)).toBe(true);
			expect({
				requests: patched.requests.length,
				takenIn: preserveDataOf(patched.sessionManager, patched.compactionId),
				controlRequests: control.requests.length,
				conversation: conversation(continuation as AgentMessage[]),
				partial: JSON.stringify(continuation).includes(FIRST_TEXT),
				reminder: reminderOf(continuation),
				callAndResult: callAndResultsOf(continuation, TOOL_CALL_ID),
			}).toEqual({
				requests: 2,
				takenIn: { probe: "after" },
				controlRequests: 2,
				conversation: conversation(controlContinuation as AgentMessage[]),
				partial: true,
				reminder: reminderOf(controlContinuation),
				callAndResult: first === CUT_AFTER_CALL ? ["call", "result"] : [],
			});
		},
		60_000,
	);

	it("sends the native replay payload another writer put in place while the continuation waited, with the kept turn", async () => {
		const patched = await run(CUT_AFTER_TEXT, anthropicNative("SIG-OLD"), anthropicNative("SIG-NEW"));

		const continuation = patched.requests[1] ?? [];
		const sent = JSON.stringify(continuation);
		expect({
			requests: patched.requests.length,
			before: JSON.stringify(patched.requests[0] ?? []).includes("SIG-OLD"),
			old: sent.includes("SIG-OLD"),
			replacement: sent.includes("SIG-NEW"),
			partial: sent.includes(FIRST_TEXT),
			reminder: continuation.some(message => message.role === "developer"),
			callAndResult: callAndResultsOf(continuation, TOOL_CALL_ID),
		}).toEqual({
			requests: 2,
			before: true,
			old: false,
			replacement: true,
			partial: true,
			reminder: true,
			callAndResult: [],
		});
	}, 60_000);

	it("builds nothing again for a patch of the stored no-reasoning variant alone while the continuation waited", async () => {
		const patched = await run(CUT_AFTER_TEXT, archiveSlot(), archiveSlot(VARIANT));

		const continuation = patched.requests[1] ?? [];
		expect({
			requests: patched.requests.length,
			takenIn: preserveDataOf(patched.sessionManager, patched.compactionId),
			// No replay put the context's summary in place of the one the session started with.
			sameSummary: patched.summaries[0] !== undefined && patched.summaries[0] === patched.summaries[1],
			partial: JSON.stringify(continuation).includes(FIRST_TEXT),
			reminder: continuation.some(message => message.role === "developer"),
		}).toEqual({
			requests: 2,
			takenIn: archiveSlot(VARIANT),
			sameSummary: true,
			partial: true,
			reminder: true,
		});
	}, 60_000);

	it("drops a patched no-reasoning variant without its rendered part, and builds nothing again, while the continuation waited", async () => {
		// As an older build stored it: nothing shows which summary it was built from, so it is not valid.
		const { renderedSummary: _rendered, ...older } = VARIANT;
		const patched = await run(CUT_AFTER_TEXT, archiveSlot(), archiveSlot(older));

		const continuation = patched.requests[1] ?? [];
		expect({
			requests: patched.requests.length,
			takenIn: preserveDataOf(patched.sessionManager, patched.compactionId),
			sameSummary: patched.summaries[0] !== undefined && patched.summaries[0] === patched.summaries[1],
			partial: JSON.stringify(continuation).includes(FIRST_TEXT),
			reminder: continuation.some(message => message.role === "developer"),
		}).toEqual({
			requests: 2,
			takenIn: archiveSlot(),
			sameSummary: true,
			partial: true,
			reminder: true,
		});
	}, 60_000);
});
