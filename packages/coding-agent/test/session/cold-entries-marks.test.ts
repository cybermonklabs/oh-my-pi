import { describe, expect, it, vi } from "bun:test";
import { heapStats } from "bun:jsc";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { BlobStore, type SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { isSuccessfulCheckpointEntry } from "@oh-my-pi/pi-coding-agent/session/checkpoint-entries";
import {
	COLD_JSON_MAX_BYTES,
	COLD_TOOL_CALLS_MAX_BYTES,
	COLD_TOOL_START_MAX_BYTES,
	convertToColdEntry,
	copyColdEntry,
	hydrateColdEntry,
	isColdEntry,
} from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { coldMarkChanges } from "@oh-my-pi/pi-coding-agent/session/cold-mark-changes";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import {
	approvedPlanFileOf,
	assistantToolCallContent,
	COLD_ENTRY_MARKS,
	COLD_OWNER,
	coldApprovedPlanFileMark,
	coldCheckpointToolMark,
	coldEvalCallMark,
	coldJournaledPrompt,
	coldLiveVoiceScopeMark,
	coldRolloverRequestMark,
	coldStoredPromptSummaryMark,
	coldToolCallsMark,
	coldToolStartMark,
	customMessageOpensUserTurn,
	isEvalActivityEntry,
} from "@oh-my-pi/pi-coding-agent/session/cold-message";
import {
	collectPendingToolCalls,
	lastBatchStarted,
	readToolExecutionStart,
	restorableTurnReducer,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	toolExecutionStartTimes,
	ToolFactsIndex,
	toolStartTimesOnBranch,
	turnTailReducer,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	LIVE_DELEGATION_MESSAGE_TYPE,
	LIVE_ENDED_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { customMessageLiveVoiceScope, isRolloverRequestEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type {
	CustomEntry,
	CustomMessageEntry,
	ModeChangeEntry,
	SessionEntry,
	SessionMessageEntry,
	WritableEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	journaledPromptDigestOf,
	storedPromptOfEntry,
	storedPromptSummaryOf,
} from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";

const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

/** Tree fields for a standalone record, as a transcript reader supplies them. */
function fields(id: string) {
	return { id, parentId: null, timestamp: TIMESTAMP };
}

/** A string that brings the JSON text of `build(pad)` to exactly `bytes` bytes. */
function padTo(bytes: number, build: (pad: string) => unknown): string {
	return "p".repeat(bytes - Buffer.byteLength(JSON.stringify(build("")), "utf8"));
}

function startData(intent: string) {
	return { toolCallId: "call-1", toolName: "bash", intent, startedAt: TIMESTAMP };
}

function startEntry(intent: string): CustomEntry {
	return { ...fields("start"), type: "custom", customType: TOOL_EXECUTION_START_CUSTOM_TYPE, data: startData(intent) };
}

function callTurn(command: string, name = "bash"): SessionMessageEntry {
	return {
		...fields("call"),
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: BODY },
				{ type: "toolCall", id: "call-1", name, arguments: { command } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			timestamp: 1,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	};
}

/** The tool calls mark of {@link callTurn} named `name`: each call's `type`, `id` and `name`, each other block null. */
function callMark(name = "bash") {
	return [null, { type: "toolCall" as const, id: "call-1", name }];
}

/** A custom message whose `content` the store holds once it is cold. */
function customMessage(customType: string, extra?: Partial<CustomMessageEntry>): CustomMessageEntry {
	return { ...fields("message"), type: "custom_message", customType, content: BODY, display: false, ...extra };
}

/** A `message` entry of a custom message whose `content` the store holds once it is cold. */
function customMessageEntry(customType: string, attribution: "user" | "agent"): SessionMessageEntry {
	return {
		...fields("custom"),
		type: "message",
		message: { role: "custom", customType, content: BODY, display: true, attribution, timestamp: 1 },
	};
}

/** A stored prompt whose `data` the store holds once it is cold. */
function storedPrompt(): CustomEntry {
	return {
		...fields("prompt"),
		type: "custom",
		customType: SYSTEM_PROMPT_CUSTOM_TYPE,
		data: {
			digest: "prompt",
			blocks: [BODY],
			toolNames: ["eval"],
			toolCommandNames: [],
			skills: [],
			operatorDigest: "operator",
			requestSwitches: { pruneToolDescriptions: false, intentTracing: true },
		},
	};
}

/**
 * What each reader of a cold entry's marks answers from them, reading no record: a turn's calls without their
 * `arguments` and a start without its `args`, which the readers read back from the store ({@link markReaderAnswers}).
 */
function answersFromMarks(entry: SessionEntry) {
	const start = readToolExecutionStart(entry);
	return {
		rolloverRequest: isRolloverRequestEntry(entry),
		// entryLiveVoiceScopeChange in session-context.ts, which the module keeps to itself, reads the mark so.
		liveVoiceScope:
			entry.type === "custom_message"
				? (coldLiveVoiceScopeMark(entry) ?? customMessageLiveVoiceScope(entry))
				: undefined,
		approvedPlanFile: entry.type === "mode_change" ? approvedPlanFileOf(entry) : undefined,
		storedPromptSummary: storedPromptSummaryOf(entry),
		journaledPromptDigest: journaledPromptDigestOf(entry),
		// promptRecord in append-only-system-prompt.ts, which the module keeps to itself, reads the mark so.
		journalOnlyPrompt:
			entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE
				? (coldJournaledPrompt(entry)?.journalOnly ?? (isRecord(entry.data) && entry.data.journalOnly === true))
				: undefined,
		evalCall: entry.type === "message" ? isEvalActivityEntry(entry) : undefined,
		toolCalls:
			entry.type === "message"
				? assistantToolCallContent(entry).flatMap(block =>
						block?.type === "toolCall" ? [{ type: block.type, id: block.id, name: block.name }] : [],
					)
				: undefined,
		checkpoint: isSuccessfulCheckpointEntry(entry),
		toolStart: start && {
			toolCallId: start.toolCallId,
			toolName: start.toolName,
			startedAt: start.startedAt,
			intent: start.intent,
			hasArgs: "args" in start,
		},
		opensUserTurn: customMessageOpensUserTurn(entry),
	};
}

/**
 * What each reader of a cold entry's marks answers ({@link answersFromMarks}), with the calls pending after the entry
 * alone, whose arguments, and a start's `args`, a cold entry's readers read back from the store.
 */
function markReaderAnswers(entry: SessionEntry) {
	return { ...answersFromMarks(entry), pendingToolCalls: collectPendingToolCalls([entry]) };
}

/** Whether `entry` carries any mark. */
function hasMarks(entry: SessionEntry): boolean {
	return COLD_ENTRY_MARKS.some(mark => Object.hasOwn(entry, mark));
}

/** `holder[key] = value` as a data property, written without any setter the field had. */
function redefine(holder: object, key: string, value: unknown): void {
	Object.defineProperty(holder, key, { value, writable: true, enumerable: true, configurable: true });
}

/** A write of `entry[key]` as a caller holding the entry from `getEntries` makes it, before it announces it. */
function assign(key: string, value: unknown): (entry: SessionEntry) => void {
	return entry => redefine(entry, key, value);
}

/** The message of a `message` entry, whose fields a caller holding the entry can write. */
function messageOf(entry: SessionEntry): Record<string, unknown> {
	if (entry.type !== "message" || !isRecord(entry.message)) throw new Error("Expected a message entry");
	return entry.message;
}

/** The `details` of a `bash` result that ran `checkpoint` through the command transport. */
const CHECKPOINT_DETAILS = { toolCommands: [{ tool: "checkpoint", mode: "execute", exitCode: 0 }], output: BODY };

/** A `bash` result with a copy of `details`, which the store holds once it is cold. */
function bashResult(details: unknown): SessionMessageEntry {
	return {
		...fields("result"),
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: BODY }],
			details: structuredClone(details),
			isError: false,
			timestamp: 2,
		},
	};
}

/** The session's notice of a change naming `entry` (`updateEntryBody`, `patchEntries`), as its entry index hears it. */
function announce(entry: SessionEntry): void {
	coldMarkChanges.create([]).changed(entry);
}

type ConvertOptions = Parameters<typeof convertToColdEntry>[2];

/** As a load converts the entries it parsed itself (`#streamTranscript` in session-manager.ts). */
const LOADED = { imagesExternalized: true, paced: true };

/**
 * Converts one of two equal entries `build` makes with `options`, applies `edit` to both, expecting it to change a
 * mark reader's answer and to leave the cold one cold, announces the change to the cold one, and runs `check` on the
 * two.
 */
function afterAnnouncedEdit(
	build: () => SessionEntry,
	edit: (entry: SessionEntry) => void,
	check: (whole: SessionEntry, cold: SessionEntry) => void,
	options: ConvertOptions = { imagesExternalized: true },
): void {
	using dir = TempDir.createSync("@omp-cold-mark-writes-");
	const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
	try {
		const whole = build();
		const cold = build();
		expect(convertToColdEntry(cold, () => store, options)).toBe(true);
		expect(hasMarks(cold)).toBe(true);
		const before = markReaderAnswers(whole);
		edit(whole);
		edit(cold);
		expect(markReaderAnswers(whole)).not.toEqual(before);
		expect(isColdEntry(cold)).toBe(true);
		announce(cold);
		check(whole, cold);
	} finally {
		store.close();
	}
}

/** {@link afterAnnouncedEdit}, expecting the cold entry and a copy of it to answer every reader as the whole one does. */
function expectEditAnsweredAsWhole(
	build: () => SessionEntry,
	edit: (entry: SessionEntry) => void,
	options?: ConvertOptions,
): void {
	afterAnnouncedEdit(
		build,
		edit,
		(whole, cold) => {
			expect(markReaderAnswers(cold)).toEqual(markReaderAnswers(whole));
			expect(markReaderAnswers(copyColdEntry(cold))).toEqual(markReaderAnswers(whole));
		},
		options,
	);
}

/**
 * {@link afterAnnouncedEdit}, expecting the cold entry to answer every reader as the whole one does, for an edit no
 * copy carries: a copy of a cold entry takes the message the entry keeps behind its `message` accessor.
 */
function expectColdAnsweredAsWhole(build: () => SessionEntry, edit: (entry: SessionEntry) => void): void {
	afterAnnouncedEdit(build, edit, (whole, cold) => {
		expect(markReaderAnswers(cold)).toEqual(markReaderAnswers(whole));
	});
}

describe("cold-entry marks across copying and hydration", () => {
	// A persisted copy and a fork copy cold entries over the same record. Losing a voice-scope mark would make each
	// context rebuild read older message bodies, even if the other cold marks survived the copy.
	it("copies open, closed and unchanged voice scopes without reading bodies, and clears them on hydration", () => {
		using dir = TempDir.createSync("@omp-cold-voice-marks-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			for (const [customType, expected] of [
				[LIVE_DELEGATION_MESSAGE_TYPE, "open"],
				[LIVE_ENDED_MESSAGE_TYPE, "closed"],
				["fixture-note", "none"],
			] as const) {
				const entry: CustomMessageEntry = {
					...fields(customType),
					type: "custom_message",
					customType,
					content: BODY,
					display: false,
					attribution: "agent",
				};
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
				const before = store.materializations;
				const copy = copyColdEntry(entry);
				expect(coldLiveVoiceScopeMark(entry)).toBe(expected);
				expect(coldLiveVoiceScopeMark(copy)).toBe(expected);
				expect(store.materializations).toBe(before);
				expect(hydrateColdEntry(copy)).toBe(true);
				expect(coldLiveVoiceScopeMark(copy)).toBeUndefined();
				// Hydrating a copy must not clear the source's mark over the shared record.
				expect(coldLiveVoiceScopeMark(entry)).toBe(expected);
			}
		} finally {
			store.close();
		}
	});

	// A session stamps each entry it writes with a `runtime` whose unset `label` is undefined. A check of the marks
	// that refused such a value would read the record of each of these entries back on every walk of the branch.
	it("answers unchanged entries this process wrote from their marks, reading no record", () => {
		using dir = TempDir.createSync("@omp-cold-stamped-marks-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const runtime = { version: "test", label: undefined };
			const builds: (() => SessionEntry)[] = [
				() => customMessage("irc:incoming", { runtime, details: { fromParent: true } }),
				() => customMessage(LIVE_DELEGATION_MESSAGE_TYPE, { runtime }),
				() => ({ ...storedPrompt(), runtime }),
				() => ({
					...fields("mode"),
					runtime,
					type: "mode_change",
					mode: "plan",
					data: { approvedPlanFilePath: "approved.md", objective: BODY },
				}),
			];
			const cold = builds.map(build => build());
			for (const entry of cold) {
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			}
			const before = store.materializations;
			expect(cold.map(markReaderAnswers)).toEqual(builds.map(build => markReaderAnswers(build())));
			expect(store.materializations).toBe(before);
		} finally {
			store.close();
		}
	});

	// These three readers decide which request a rollover recovers, which plan a resume restores, and whether a
	// resumed process reports lost eval state. They must answer from a copied cold entry, then use edits after it is
	// made whole rather than a stale mark.
	it("keeps rollover, plan and eval answers cold on copies and uses the edited body after hydration", () => {
		using dir = TempDir.createSync("@omp-cold-reader-marks-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const request: CustomMessageEntry = {
				...fields("request"),
				type: "custom_message",
				customType: "irc:incoming",
				content: BODY,
				display: false,
				details: { fromParent: true, text: BODY },
			};
			const plan: ModeChangeEntry = {
				...fields("plan"),
				type: "mode_change",
				mode: "plan",
				data: { approvedPlanFilePath: "approved.md", objective: BODY },
			};
			const call: SessionMessageEntry = {
				...fields("eval"),
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "eval-1", name: "eval", arguments: { code: BODY } }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "toolUse",
					timestamp: 1,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			};
			const entries: SessionEntry[] = [request, plan, call];
			for (const entry of entries) {
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			}
			const before = store.materializations;
			const copiedRequest = copyColdEntry(request);
			const copiedPlan = copyColdEntry(plan);
			const copiedCall = copyColdEntry(call);
			if (copiedPlan.type !== "mode_change" || copiedCall.type !== "message") throw new Error("Wrong copied entry");
			expect(coldRolloverRequestMark(copiedRequest)).toBe(true);
			expect(approvedPlanFileOf(copiedPlan)).toBe("approved.md");
			expect(isEvalActivityEntry(copiedCall)).toBe(true);
			expect(store.materializations).toBe(before);
			for (const entry of [copiedRequest, copiedPlan, copiedCall]) expect(hydrateColdEntry(entry)).toBe(true);
			expect(coldRolloverRequestMark(copiedRequest)).toBeUndefined();
			expect(coldApprovedPlanFileMark(copiedPlan)).toBeUndefined();
			expect(coldEvalCallMark(copiedCall)).toBeUndefined();
			(copiedPlan as WritableEntry<ModeChangeEntry>).data = { approvedPlanFilePath: "updated.md" };
			if (copiedCall.message.role !== "assistant") throw new Error("Expected assistant turn");
			(copiedCall.message as AssistantMessage).content = [{ type: "text", text: "No eval call" }];
			expect(approvedPlanFileOf(copiedPlan)).toBe("updated.md");
			expect(isEvalActivityEntry(copiedCall)).toBe(false);
		} finally {
			store.close();
		}
	});

	// A resume without a record folds every turn, start marker and result of the branch for the calls an interrupted
	// turn left and the newest checkpoint. A copy must answer from memory too, and an entry made whole must answer from
	// its edited body rather than a stale mark.
	it("keeps call, checkpoint and start marker answers cold on copies and uses the edited body after hydration", () => {
		using dir = TempDir.createSync("@omp-cold-reader-marks-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const toolCall = { type: "toolCall" as const, id: "call-1", name: "bash", arguments: { command: "ls" } };
			const call: SessionMessageEntry = {
				...fields("call"),
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: BODY }, toolCall],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "toolUse",
					timestamp: 1,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			};
			const result: SessionMessageEntry = {
				...fields("result"),
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: BODY }],
					details: { toolCommands: [{ tool: "checkpoint", mode: "execute", exitCode: 0 }] },
					isError: false,
					timestamp: 2,
				},
			};
			const start: CustomEntry = {
				...fields("start"),
				type: "custom",
				customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
				data: { toolCallId: "call-1", toolName: "bash", args: { command: "ls" }, startedAt: TIMESTAMP },
			};
			for (const entry of [call, result, start]) {
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			}
			const before = store.materializations;
			const copiedCall = copyColdEntry(call);
			const copiedResult = copyColdEntry(result);
			const copiedStart = copyColdEntry(start);
			if (copiedCall.type !== "message" || copiedResult.type !== "message") throw new Error("Wrong copied entry");
			expect(assistantToolCallContent(copiedCall)).toEqual([null, { type: "toolCall", id: "call-1", name: "bash" }]);
			expect(isSuccessfulCheckpointEntry(copiedResult)).toBe(true);
			expect(answersFromMarks(copiedStart).toolStart).toEqual({
				toolCallId: "call-1",
				toolName: "bash",
				startedAt: TIMESTAMP,
				intent: undefined,
				hasArgs: true,
			});
			expect(store.materializations).toBe(before);
			// The call's arguments and the start's `args` stay in the store: a reader that takes them reads them back.
			expect(collectPendingToolCalls([copiedCall])).toEqual([
				{ toolName: "bash", assistantTimestamp: 1, toolCallId: "call-1", args: { command: "ls" } },
			]);
			expect({ ...readToolExecutionStart(copiedStart) }).toEqual({
				toolCallId: "call-1",
				toolName: "bash",
				args: { command: "ls" },
				startedAt: TIMESTAMP,
			});
			for (const entry of [copiedCall, copiedResult, copiedStart]) expect(hydrateColdEntry(entry)).toBe(true);
			expect(coldToolCallsMark(copiedCall)).toBeUndefined();
			expect(coldCheckpointToolMark(copiedResult)).toBeUndefined();
			expect(coldToolStartMark(copiedStart)).toBeUndefined();
			if (copiedCall.message.role !== "assistant" || copiedResult.message.role !== "toolResult") {
				throw new Error("Wrong hydrated message");
			}
			(copiedCall.message as AssistantMessage).content = [{ type: "text", text: "No call" }];
			(copiedResult.message as ToolResultMessage).details = { exitCode: 0 };
			if (copiedStart.type !== "custom") throw new Error("Wrong copied start marker");
			(copiedStart as WritableEntry<CustomEntry>).data = {
				toolCallId: "call-2",
				toolName: "read",
				startedAt: TIMESTAMP,
			};
			expect(assistantToolCallContent(copiedCall)).toEqual([{ type: "text", text: "No call" }]);
			expect(isSuccessfulCheckpointEntry(copiedResult)).toBe(false);
			expect(readToolExecutionStart(copiedStart)?.toolCallId).toBe("call-2");
		} finally {
			store.close();
		}
	});

	// The marks hold a call's id and name or a start only while they fit their bound: a start with a long intent, or a
	// call with a long name, must not stay resident on every cold entry, and its readers then read it back whole.
	it("keeps a call or start mark at exactly its bound and none one byte over it, answering the same either way", () => {
		using dir = TempDir.createSync("@omp-cold-mark-bounds-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const startPad = padTo(COLD_TOOL_START_MAX_BYTES, pad => readToolExecutionStart(startEntry(pad)));
			const namePad = padTo(COLD_TOOL_CALLS_MAX_BYTES, callMark);
			for (const [extra, kept] of [
				["", true],
				["p", false],
			] as const) {
				const whole = startEntry(startPad + extra);
				const start = startEntry(startPad + extra);
				expect(convertToColdEntry(start, () => store, { imagesExternalized: true })).toBe(true);
				expect(coldToolStartMark(start) !== undefined).toBe(kept);
				expect(readToolExecutionStart(start)).toEqual(readToolExecutionStart(whole)!);

				const wholeTurn = callTurn("ls", namePad + extra);
				const turn = callTurn("ls", namePad + extra);
				expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
				expect(coldToolCallsMark(turn) !== undefined).toBe(kept);
				expect(markReaderAnswers(turn)).toEqual(markReaderAnswers(wholeTurn));
			}
		} finally {
			store.close();
		}
	});

	// A mark is decided each time its entry goes cold: a start or call edited across the bound while whole must not
	// keep the mark of an earlier cooling, which would answer with the old value or keep a large one resident.
	it("decides the call and start marks again at each cooling of an edited entry", () => {
		using dir = TempDir.createSync("@omp-cold-mark-recool-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const start = startEntry("list");
			const turn = callTurn("list", "list");
			for (const [value, kept] of [
				["list", true],
				[`long ${BODY}`, false],
				["list again", true],
				[`longer ${BODY}`, false],
				["", true],
			] as const) {
				if (hydrateColdEntry(start)) (start as WritableEntry<CustomEntry>).data = startData(value);
				const edited = callTurn(value, value).message;
				if (hydrateColdEntry(turn) && turn.message.role === "assistant" && edited.role === "assistant") {
					(turn.message as AssistantMessage).content = edited.content;
				}
				expect(convertToColdEntry(start, () => store, { imagesExternalized: true })).toBe(true);
				expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
				expect(coldToolStartMark(start) !== undefined).toBe(kept);
				expect(coldToolCallsMark(turn) !== undefined).toBe(kept);
				expect(readToolExecutionStart(start)?.intent).toBe(value);
				expect(markReaderAnswers(turn)).toEqual(markReaderAnswers(callTurn(value, value)));
			}
		} finally {
			store.close();
		}
	});

	// A tool result's `toolName` and `isError` stay writable on a cold entry, and a write to them neither rehydrates
	// it nor drops its mark: whether it is a successful checkpoint must follow them as a whole entry's answer does.
	it("answers a checkpoint result edited in place as a whole entry does", () => {
		using dir = TempDir.createSync("@omp-cold-checkpoint-edits-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const result = (toolName: string, details: unknown): SessionMessageEntry => ({
				...fields("result"),
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName,
					content: [{ type: "text", text: BODY }],
					details,
					isError: false,
					timestamp: 2,
				},
			});
			const transported = { toolCommands: [{ tool: "checkpoint", mode: "execute", exitCode: 0 }], output: BODY };
			const direct = { startedAt: TIMESTAMP, output: BODY };
			const edits: [string, unknown, (message: { toolName: string; isError: boolean }) => void][] = [
				["checkpoint", direct, message => (message.isError = true)],
				["checkpoint", direct, message => (message.toolName = "rewind")],
				["checkpoint", direct, message => (message.toolName = "bash")],
				["bash", transported, message => (message.toolName = "checkpoint")],
				["bash", transported, message => (message.toolName = "read")],
				["bash", transported, message => (message.isError = true)],
				["rewind", direct, message => (message.toolName = "checkpoint")],
			];
			for (const [toolName, details, edit] of edits) {
				const whole = result(toolName, details);
				const cold = result(toolName, details);
				expect(convertToColdEntry(cold, () => store, { imagesExternalized: true })).toBe(true);
				expect(isSuccessfulCheckpointEntry(cold)).toBe(isSuccessfulCheckpointEntry(whole));
				if (whole.message.role !== "toolResult" || cold.message.role !== "toolResult") throw new Error("No result");
				edit(whole.message);
				edit(cold.message);
				expect(isSuccessfulCheckpointEntry(cold)).toBe(isSuccessfulCheckpointEntry(whole));
			}
		} finally {
			store.close();
		}
	});

	// A start whose data names no `startedAt` starts at its entry's `timestamp`, which stays writable on a cold entry:
	// an edit of it must move the cold start as it moves the whole one, while a start its data names keeps that time.
	it("starts a marker without its own start time at the entry's current timestamp, as a whole entry does", () => {
		using dir = TempDir.createSync("@omp-cold-start-timestamp-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const marker = (data: object): CustomEntry => ({
				...fields("start"),
				type: "custom",
				customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
				data,
			});
			const later = "2026-01-02T00:00:00.000Z";
			for (const data of [
				{ toolCallId: "call-1", toolName: "bash", intent: "list" },
				{ toolCallId: "call-1", toolName: "bash", intent: "list", startedAt: TIMESTAMP },
			]) {
				const whole = marker(data);
				const cold = marker(data);
				expect(convertToColdEntry(cold, () => store, { imagesExternalized: true })).toBe(true);
				expect(coldToolStartMark(cold)).toBeDefined();
				whole.timestamp = later;
				cold.timestamp = later;
				const before = store.materializations;
				expect(readToolExecutionStart(cold)).toEqual(readToolExecutionStart(whole)!);
				expect(toolExecutionStartTimes([cold])).toEqual(toolExecutionStartTimes([whole]));
				expect(store.materializations).toBe(before);
			}
		} finally {
			store.close();
		}
	});

	// Same prompt bytes may have been sent with any of the four exact request-switch pairs. A digest-only
	// existence shortcut would hide a changed pair; a full-record lookup would pull cold prompt blocks into memory.
	it("keeps current and provable legacy request switches in cold summaries, independently of the digest", () => {
		using dir = TempDir.createSync("@omp-cold-prompt-marks-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			for (const pruneToolDescriptions of [false, true]) {
				for (const intentTracing of [false, true]) {
					for (const legacy of [false, true]) {
						const switches = { pruneToolDescriptions, intentTracing };
						const entry: CustomEntry = {
							...fields(`prompt-${pruneToolDescriptions}-${intentTracing}-${legacy}`),
							type: "custom",
							customType: SYSTEM_PROMPT_CUSTOM_TYPE,
							data: {
								digest: "same-prompt",
								blocks: [BODY],
								toolNames: ["eval"],
								skills: [],
								operatorDigest: "operator",
								...(legacy
									? {
											xdevNames: ["lookup"],
											settingsRead: [
												{ id: "inlineToolDescriptors", value: pruneToolDescriptions ? "on" : "off" },
												{ id: "tools.intentTracing", value: intentTracing },
											],
										}
									: { toolCommandNames: ["lookup"], requestSwitches: switches }),
							},
						};
						expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
						const before = store.materializations;
						const copy = copyColdEntry(entry);
						expect(storedPromptSummaryOf(copy)).toEqual({ digest: "same-prompt", requestSwitches: switches });
						// Every copy shares this mark, so a write through one copy's answer would change the others'.
						const summary = storedPromptSummaryOf(copy);
						expect(summary && Reflect.set(summary, "digest", "another-prompt")).toBe(false);
						expect(
							summary?.requestSwitches &&
								Reflect.set(summary.requestSwitches, "pruneToolDescriptions", !pruneToolDescriptions),
						).toBe(false);
						expect(storedPromptSummaryOf(entry)).toEqual({ digest: "same-prompt", requestSwitches: switches });
						expect(store.materializations).toBe(before);
						// A full read still supplies the command inventory used by resume notices, historical spelling included.
						expect(storedPromptOfEntry(copy)?.toolCommandNames).toEqual(["lookup"]);
						expect(hydrateColdEntry(copy)).toBe(true);
						expect(coldStoredPromptSummaryMark(copy)).toBeUndefined();
						if (copy.type !== "custom") throw new Error("Expected prompt record");
						(copy as WritableEntry<CustomEntry>).data = {
							modelKey: "append-only",
							digest: "same-prompt",
							blocks: [BODY],
						};
						expect(storedPromptSummaryOf(copy)).toBeUndefined();
					}
				}
			}
		} finally {
			store.close();
		}
	});

	it("recognizes a cold journal-only prompt without reading it or treating it as a replay record", () => {
		using dir = TempDir.createSync("@omp-cold-journal-prompt-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entry: CustomEntry = {
				...fields("journal-prompt"),
				type: "custom",
				customType: SYSTEM_PROMPT_CUSTOM_TYPE,
				data: { digest: "d1", blocks: [BODY], journalOnly: true },
			};
			expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			const before = store.materializations;
			const copy = copyColdEntry(entry);
			expect(journaledPromptDigestOf(copy)).toBe("d1");
			expect(coldJournaledPrompt(copy)?.journalOnly).toBe(true);
			expect(storedPromptSummaryOf(copy)).toBeUndefined();
			expect(store.materializations).toBe(before);
		} finally {
			store.close();
		}
	});
});

// A caller holding entries from `getEntries` can change what a cold entry keeps in memory and announce the change as
// the session asks (`updateEntryBody` and `patchEntries` name the entry; `session-entry-indexes.ts`): a mark decided
// before must not answer for what the change replaced. One case per test, so a run where the notice drops nothing
// fails each.
describe("cold-entry marks after a change the session announces", () => {
	it("answers a custom message whose customType is assigned as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage(LIVE_DELEGATION_MESSAGE_TYPE),
			assign("customType", LIVE_ENDED_MESSAGE_TYPE),
		);
	});

	it("answers an IRC message whose details are assigned as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage("irc:incoming", { details: { fromParent: false } }),
			assign("details", { fromParent: true }),
		);
	});

	it("answers a stored prompt whose customType is assigned as the whole entry does", () => {
		expectEditAnsweredAsWhole(storedPrompt, assign("customType", "fixture-record"));
	});

	it("answers an IRC message given details it lacked as the whole message does", () => {
		expectEditAnsweredAsWhole(() => customMessage("irc:incoming"), assign("details", { fromParent: true }));
	});

	it("answers an IRC message whose details are deleted as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage("irc:incoming", { details: { fromParent: true } }),
			entry => {
				Reflect.deleteProperty(entry, "details");
			},
		);
	});

	it("answers a mode change whose stored data is deleted and assigned again as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			(): ModeChangeEntry => ({
				...fields("mode"),
				type: "mode_change",
				mode: "plan",
				data: { approvedPlanFilePath: "approved.md", objective: BODY },
			}),
			entry => {
				Reflect.deleteProperty(entry, "data");
				redefine(entry, "data", { approvedPlanFilePath: "other.md" });
			},
		);
	});

	it("answers an IRC message whose stored content is deleted and details added as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage("irc:incoming"),
			entry => {
				Reflect.deleteProperty(entry, "content");
				redefine(entry, "details", { fromParent: true });
			},
		);
	});

	it("answers a skill prompt whose details are rewritten as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage(SKILL_PROMPT_MESSAGE_TYPE, { attribution: "user", details: { duringLiveCall: true } }),
			assign("details", { duringLiveCall: false }),
		);
	});

	it("answers an IRC message whose details and display are written together as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage("irc:incoming", { details: { fromParent: false } }),
			entry => {
				redefine(entry, "details", { fromParent: true });
				redefine(entry, "display", true);
			},
		);
	});

	it("answers a live delegation whose customType and display are written together as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage(LIVE_DELEGATION_MESSAGE_TYPE),
			entry => {
				redefine(entry, "customType", LIVE_ENDED_MESSAGE_TYPE);
				redefine(entry, "display", true);
			},
		);
	});

	// The stored prompt's reader takes its mark before it looks at the entry's type.
	it("answers a stored prompt whose type is changed as the whole entry does", () => {
		expectEditAnsweredAsWhole(storedPrompt, assign("type", "custom_message"));
	});

	// Whether a custom message opens a person's turn follows its `customType` and `attribution`, in either form: a
	// `custom_message` entry, or a `message` entry whose message the entry keeps behind its `message` accessor.
	it("answers a collab prompt whose customType is assigned as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage(COLLAB_PROMPT_MESSAGE_TYPE, { attribution: "user" }),
			assign("customType", "fixture-note"),
		);
	});

	it("answers a skill prompt whose attribution is assigned as the whole message does", () => {
		expectEditAnsweredAsWhole(
			() => customMessage(SKILL_PROMPT_MESSAGE_TYPE, { attribution: "user" }),
			assign("attribution", "agent"),
		);
	});

	it("answers a skill prompt given the attribution it lacked as the whole message does", () => {
		expectEditAnsweredAsWhole(() => customMessage(SKILL_PROMPT_MESSAGE_TYPE), assign("attribution", "user"));
	});

	it("answers an entry of a collab prompt whose customType is assigned as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => customMessageEntry(COLLAB_PROMPT_MESSAGE_TYPE, "user"),
			entry => redefine(messageOf(entry), "customType", "fixture-note"),
		);
	});

	it("answers an entry of a skill prompt whose attribution is assigned as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => customMessageEntry(SKILL_PROMPT_MESSAGE_TYPE, "agent"),
			entry => redefine(messageOf(entry), "attribution", "user"),
		);
	});

	it("answers an entry of a collab prompt whose role is assigned as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => customMessageEntry(COLLAB_PROMPT_MESSAGE_TYPE, "user"),
			entry => redefine(messageOf(entry), "role", "user"),
		);
	});

	// A turn's, a result's or a start marker's mark is decided from a role the entry keeps in memory and from fields the
	// store holds behind accessors, which are configurable: deleting or redefining one runs no setter, and the entry
	// stays cold.
	it("answers an eval turn whose role is assigned as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => callTurn("ls", "eval"),
			entry => redefine(messageOf(entry), "role", "user"),
		);
	});

	it("answers an eval turn whose stored content is redefined as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => callTurn("ls", "eval"),
			entry => redefine(messageOf(entry), "content", [{ type: "text", text: "No call" }]),
		);
	});

	it("answers an eval turn whose stored content is deleted and assigned again as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => callTurn("ls", "eval"),
			entry => {
				const message = messageOf(entry);
				Reflect.deleteProperty(message, "content");
				redefine(message, "content", [{ type: "text", text: "No call" }]);
			},
		);
	});

	it("answers an eval turn whose message is redefined on the entry as the whole entry does", () => {
		expectColdAnsweredAsWhole(
			() => callTurn("ls", "eval"),
			entry => redefine(entry, "message", callTurn("ls").message),
		);
	});

	// A turn a load converts: the calls a change puts in place of its content must answer once the mark is recorded
	// again, frozen or not, whatever the caller that handed them in writes after.
	it("answers a loaded turn whose stored content is redefined with other calls as the whole turn does", () => {
		expectEditAnsweredAsWhole(
			() => callTurn("ls"),
			entry =>
				redefine(messageOf(entry), "content", [
					{ type: "toolCall", id: "call-2", name: "read", arguments: { path: "notes.md" } },
				]),
			LOADED,
		);
	});

	it("answers a loaded turn whose stored content is redefined with frozen calls as the whole turn does", () => {
		expectEditAnsweredAsWhole(
			() => callTurn("ls"),
			entry => {
				const args = Object.freeze({ path: "notes.md" });
				const call = Object.freeze({ type: "toolCall", id: "call-2", name: "read", arguments: args });
				redefine(messageOf(entry), "content", Object.freeze([call]));
			},
			LOADED,
		);
	});

	it("answers a bash result whose stored details are redefined as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => bashResult(CHECKPOINT_DETAILS),
			entry => redefine(messageOf(entry), "details", { output: "none" }),
		);
	});

	it("answers a bash result whose stored details are deleted as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => bashResult(CHECKPOINT_DETAILS),
			entry => {
				Reflect.deleteProperty(messageOf(entry), "details");
			},
		);
	});

	it("answers a start marker whose stored data is redefined as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => startEntry("list"),
			entry => redefine(entry, "data", { ...startData("list"), toolCallId: "call-2" }),
		);
	});

	it("answers a start marker whose stored data is deleted and assigned again as the whole entry does", () => {
		expectEditAnsweredAsWhole(
			() => startEntry("list"),
			entry => {
				Reflect.deleteProperty(entry, "data");
				redefine(entry, "data", { ...startData("list"), toolCallId: "call-2" });
			},
		);
	});
});

// A mark is decided as its entry goes cold, so it is recorded only from plain data: a getter, a proxy, a `toJSON`, a
// field that is not enumerable or a prototype of the entry's own could answer the decision unlike the record the
// store writes, and so unlike what a reader computes once the mark is gone.
describe("cold-entry marks of an entry whose values are no plain data as it goes cold", () => {
	it("records no mark for such an entry", () => {
		using dir = TempDir.createSync("@omp-cold-mark-plain-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const cases: [string, () => SessionEntry][] = [
				[
					"details behind a getter",
					() =>
						customMessage("irc:incoming", {
							details: {
								get fromParent(): boolean {
									return true;
								},
							},
						}),
				],
				[
					"details behind a proxy",
					() => customMessage("irc:incoming", { details: new Proxy({ fromParent: true }, {}) }),
				],
				[
					"details with a toJSON",
					() =>
						customMessage("irc:incoming", {
							details: { fromParent: true, toJSON: () => ({ fromParent: false }) },
						}),
				],
				[
					"a field that is not enumerable",
					() => {
						const entry = customMessage(LIVE_ENDED_MESSAGE_TYPE);
						Object.defineProperty(entry, "excludeFromContext", {
							value: true,
							writable: true,
							configurable: true,
						});
						return entry;
					},
				],
				[
					"a prototype of the entry's own",
					() => Object.setPrototypeOf(customMessage("irc:incoming"), { details: { fromParent: true } }),
				],
				[
					"a turn whose role is behind a getter",
					() => {
						const turn = callTurn("ls", "eval");
						Object.defineProperty(messageOf(turn), "role", {
							get: () => "assistant",
							enumerable: true,
							configurable: true,
						});
						return turn;
					},
				],
				[
					"a turn whose message has a prototype of its own",
					() => {
						const turn = callTurn("ls", "eval");
						Object.setPrototypeOf(messageOf(turn), { stopReason: "toolUse" });
						return turn;
					},
				],
				[
					"an entry of a collab prompt whose message has a prototype of its own",
					() => {
						const entry = customMessageEntry(COLLAB_PROMPT_MESSAGE_TYPE, "user");
						Object.setPrototypeOf(messageOf(entry), { excludeFromContext: true });
						return entry;
					},
				],
			];
			const marked: string[] = [];
			for (const [name, build] of cases) {
				const entry = build();
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
				if (hasMarks(entry)) marked.push(name);
			}
			expect(marked).toEqual([]);
		} finally {
			store.close();
		}
	});
});

/** What the readers answer of cold `entry` from its fields as the store holds them: a whole entry its accessors give. */
function storedReaderAnswers(entry: SessionEntry) {
	const stored: Record<string, unknown> = { ...entry };
	if (entry.type === "message") stored.message = { ...entry.message };
	return markReaderAnswers(stored as unknown as SessionEntry);
}

// A field the store takes is read back from the record its JSON text wrote, which a `toJSON`, a getter or a value
// JSON does not keep can make differ from the value the entry held as it went cold: a mark must answer as the record.
describe("cold-entry marks of an entry whose stored fields differ from their JSON text", () => {
	it("answers an IRC message whose large details write another fromParent as its record does", () => {
		using dir = TempDir.createSync("@omp-cold-mark-record-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entry = customMessage("irc:incoming", {
				details: {
					fromParent: true,
					text: BODY,
					toJSON: () => ({ fromParent: false, text: BODY }),
				},
			});
			expect(convertToColdEntry(entry, () => store)).toBe(true);
			expect(hasMarks(entry)).toBe(true);
			expect(storedReaderAnswers(entry).rolloverRequest).toBe(false);
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			expect(markReaderAnswers(copyColdEntry(entry))).toEqual(storedReaderAnswers(entry));
		} finally {
			store.close();
		}
	});

	it("answers an eval turn whose content writes no eval call as its record does", () => {
		using dir = TempDir.createSync("@omp-cold-mark-record-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entry = callTurn("ls", "eval");
			const content = messageOf(entry).content;
			Object.defineProperty(content, "toJSON", { value: () => [{ type: "text", text: BODY }] });
			expect(convertToColdEntry(entry, () => store)).toBe(true);
			expect(hasMarks(entry)).toBe(true);
			expect(storedReaderAnswers(entry).evalCall).toBe(false);
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			expect(markReaderAnswers(copyColdEntry(entry))).toEqual(storedReaderAnswers(entry));
		} finally {
			store.close();
		}
	});

	// The cold accessors resolve the blob references the resolver finds, so a mark must answer as the resolved value.
	it("answers an eval turn whose call carries an image held as a local blob reference as its cold read does", () => {
		using dir = TempDir.createSync("@omp-cold-mark-blob-");
		const blobs = new BlobStore(dir.join("blobs"));
		const store = ColdEntryStore.open(blobs);
		try {
			const bytes = Buffer.from("tiny image");
			const { ref } = blobs.putSync(bytes);
			const entry = callTurn("ls", "eval");
			const call = messageOf(entry).content;
			if (!Array.isArray(call) || !isRecord(call[1])) throw new Error("Expected a call block");
			call[1].arguments = { command: "ls", images: [{ type: "image", data: ref, mimeType: "image/png" }] };
			expect(convertToColdEntry(entry, () => store)).toBe(true);
			expect(JSON.stringify(storedReaderAnswers(entry).pendingToolCalls)).toContain(bytes.toString("base64"));
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			expect(markReaderAnswers(copyColdEntry(entry))).toEqual(storedReaderAnswers(entry));
		} finally {
			store.close();
		}
	});

	// A blob only the store's tier holds resolves once the tier has restored it, with no write to the entry.
	it("answers an eval turn whose call image the blob tier restores after it went cold as its cold read does", async () => {
		using dir = TempDir.createSync("@omp-cold-mark-blob-");
		const bytes = Buffer.from("tiny image");
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		const ref = `blob:sha256:${hash}`;
		const tierRead = Promise.withResolvers<void>();
		const tier: SessionBlobTier = {
			store: () => {},
			sizes: async hashes => new Map(hashes.filter(name => name === hash).map(name => [name, bytes.length])),
			read: async (hashes, visit) => {
				for (const name of hashes) if (name === hash) await visit(name, bytes);
				tierRead.resolve();
			},
			repair: async () => 0,
			reference: async () => {},
			sweep: async () => ({ candidates: 0, deleted: 0, bytes: 0 }),
		};
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs"), tier));
		try {
			const entry = callTurn("ls", "eval");
			const call = messageOf(entry).content;
			if (!Array.isArray(call) || !isRecord(call[1])) throw new Error("Expected a call block");
			call[1].arguments = { command: "ls", images: [{ type: "image", data: ref, mimeType: "image/png" }] };
			expect(convertToColdEntry(entry, () => store)).toBe(true);
			// The first read of the record leaves the ref, the local store lacking it, and starts the tier's restore.
			expect(JSON.stringify(storedReaderAnswers(entry).pendingToolCalls)).toContain(ref);
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			await tierRead.promise;
			// One event-loop turn: what the restore pass does after the tier's read runs in microtasks.
			await Bun.sleep(0);
			expect(JSON.stringify(storedReaderAnswers(entry).pendingToolCalls)).toContain(bytes.toString("base64"));
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			expect(markReaderAnswers(copyColdEntry(entry))).toEqual(storedReaderAnswers(entry));
		} finally {
			store.close();
		}
	});

	// A provider image's data URL goes to the blob store as UTF-8, whatever its size, and reads back so: a lone
	// surrogate in it comes back as U+FFFD, which JSON alone would have kept.
	it("answers an eval turn whose call holds an image data URL with a lone surrogate as its cold read does", () => {
		using dir = TempDir.createSync("@omp-cold-mark-blob-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entry = callTurn("ls", "eval");
			const call = messageOf(entry).content;
			if (!Array.isArray(call) || !isRecord(call[1])) throw new Error("Expected a call block");
			call[1].arguments = { command: "ls", image_url: "data:image/png;base64,\uD800" };
			expect(convertToColdEntry(entry, () => store)).toBe(true);
			expect(JSON.stringify(storedReaderAnswers(entry).pendingToolCalls)).toContain("\uFFFD");
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			expect(markReaderAnswers(copyColdEntry(entry))).toEqual(storedReaderAnswers(entry));
		} finally {
			store.close();
		}
	});

	// An added `Array.prototype.toJSON` (no built-in replaced) serializes content the turn holds without its call.
	it("answers an eval turn whose content inherits a toJSON writing no eval call as its record does", () => {
		using dir = TempDir.createSync("@omp-cold-mark-record-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entry = callTurn("ls", "eval");
			const content = messageOf(entry).content;
			Object.defineProperty(Array.prototype, "toJSON", {
				value(this: unknown) {
					return this === content ? [{ type: "text", text: BODY }] : this;
				},
				configurable: true,
				writable: true,
			});
			try {
				expect(convertToColdEntry(entry, () => store)).toBe(true);
			} finally {
				Reflect.deleteProperty(Array.prototype, "toJSON");
			}
			expect(storedReaderAnswers(entry).evalCall).toBe(false);
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			expect(markReaderAnswers(copyColdEntry(entry))).toEqual(storedReaderAnswers(entry));
		} finally {
			store.close();
		}
	});

	// The record's JSON gives an object `Object.prototype`, whatever the prototype of the value written: a name already
	// on `Object.prototype` reads through on the cold entry and not on a null-prototype value.
	it("answers an IRC message whose large null-prototype details lack a name Object.prototype has as its record does", () => {
		using dir = TempDir.createSync("@omp-cold-mark-record-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		Object.defineProperty(Object.prototype, "fromParent", { value: true, configurable: true, writable: true });
		try {
			const details: Record<string, unknown> = Object.create(null);
			details.text = BODY;
			const entry = customMessage("irc:incoming", { details });
			expect(convertToColdEntry(entry, () => store)).toBe(true);
			expect(storedReaderAnswers(entry).rolloverRequest).toBe(true);
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			expect(markReaderAnswers(copyColdEntry(entry))).toEqual(storedReaderAnswers(entry));
		} finally {
			Reflect.deleteProperty(Object.prototype, "fromParent");
			store.close();
		}
	});

	// A message's own `toJSON` can leave out a cyclic part of what it holds, which JSON could not write; the conversion
	// runs in a worker so a walk of that part that never ends fails the test instead of stopping the file.
	it("answers an eval turn whose message serializer leaves out a cyclic part as its record does, and returns", async () => {
		const worker = new Worker(new URL("./fixtures/cold-marks-cut-cycle.worker.ts", import.meta.url).href, {
			type: "module",
		});
		const result = Promise.withResolvers<unknown>();
		worker.addEventListener("message", event => result.resolve(event.data));
		worker.addEventListener("error", event => result.reject(event.error ?? new Error(event.message)));
		// A watchdog on the real clock: a conversion that never returns posts nothing, and no fake clock can stop
		// a busy worker. The answer clears it as soon as it arrives.
		const watchdog = setTimeout(() => result.resolve("no answer in 20 s"), 20_000);
		try {
			const answer = await result.promise;
			if (!isRecord(answer)) throw new Error(String(answer));
			expect(answer.converted).toBe(true);
			expect(answer.stored).toEqual({ evalCall: false, toolCalls: [] });
			expect(answer.cold).toEqual(answer.stored);
			expect(answer.copy).toEqual(answer.stored);
		} finally {
			clearTimeout(watchdog);
			worker.terminate();
		}
	}, 40_000);

	// A message's own `toJSON` can write an array for it: the cold message's fields then read through `Array.prototype`.
	// A customType that reads as a blob reference is one the store takes, so its cold read goes to that array.
	it("answers an entry of a custom message whose serializer writes an array as its record does", () => {
		using dir = TempDir.createSync("@omp-cold-mark-record-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		Object.defineProperty(Array.prototype, "customType", {
			value: COLLAB_PROMPT_MESSAGE_TYPE,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(Array.prototype, "attribution", { value: "user", configurable: true, writable: true });
		try {
			const entry = customMessageEntry(`blob:sha256:${"a".repeat(64)}`, "user");
			Object.assign(messageOf(entry), { toJSON: () => [] });
			expect(convertToColdEntry(entry, () => store)).toBe(true);
			expect(storedReaderAnswers(entry).opensUserTurn).toBe(true);
			expect(markReaderAnswers(entry)).toEqual(storedReaderAnswers(entry));
			expect(markReaderAnswers(copyColdEntry(entry))).toEqual(storedReaderAnswers(entry));
		} finally {
			Reflect.deleteProperty(Array.prototype, "customType");
			Reflect.deleteProperty(Array.prototype, "attribution");
			store.close();
		}
	});
});

describe("cold-entry marks and the session's change notices", () => {
	// The entry index hears a change named by its target (`updateEntryBody`, `patchEntries`, a load's replays).
	it("drops the marks of the entry a change names, and of no other", () => {
		using dir = TempDir.createSync("@omp-cold-mark-notices-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const changed = customMessage(LIVE_DELEGATION_MESSAGE_TYPE);
			const other = customMessage(LIVE_DELEGATION_MESSAGE_TYPE);
			for (const entry of [changed, other]) {
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			}
			announce(changed);
			expect(hasMarks(changed)).toBe(false);
			expect(coldLiveVoiceScopeMark(other)).toBe("open");
			expect(markReaderAnswers(changed)).toEqual(markReaderAnswers(customMessage(LIVE_DELEGATION_MESSAGE_TYPE)));
		} finally {
			store.close();
		}
	});

	// A new entry list (an open, a reload, a splice of older history, a fork copy) changes no entry's content.
	it("keeps the marks of the entries a new list notes", () => {
		using dir = TempDir.createSync("@omp-cold-mark-notices-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entries = [customMessage(LIVE_DELEGATION_MESSAGE_TYPE), callTurn("ls", "eval"), startEntry("list")];
			for (const entry of entries) {
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			}
			const fresh = coldMarkChanges.create(entries);
			entries.forEach((entry, position) => fresh.note(entry, position));
			expect(entries.map(hasMarks)).toEqual([true, true, true]);
		} finally {
			store.close();
		}
	});

	// `rewriteEntries` and `notifyBodyMutated` announce a change that names no entry.
	it("drops the marks of every entry it noted at a change that names none", () => {
		using dir = TempDir.createSync("@omp-cold-mark-notices-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entries = [customMessage(LIVE_DELEGATION_MESSAGE_TYPE), callTurn("ls", "eval"), startEntry("list")];
			const index = coldMarkChanges.create(entries);
			entries.forEach((entry, position) => index.note(entry, position));
			for (const entry of entries) {
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			}
			index.unknownChange();
			expect(entries.map(hasMarks)).toEqual([false, false, false]);
			expect(entries.map(markReaderAnswers)).toEqual(
				[customMessage(LIVE_DELEGATION_MESSAGE_TYPE), callTurn("ls", "eval"), startEntry("list")].map(
					markReaderAnswers,
				),
			);
		} finally {
			store.close();
		}
	});

	// A notice that names no entry can come often; without the marks recorded again, each walk of the branch after
	// one would read the record of every entry it dropped.
	it("records the marks again at the first read after a change that names none, so a second walk reads no record", () => {
		using dir = TempDir.createSync("@omp-cold-mark-notices-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const builds: (() => SessionEntry)[] = [
				() => customMessage("irc:incoming", { details: { fromParent: true } }),
				() => customMessage(LIVE_DELEGATION_MESSAGE_TYPE),
				storedPrompt,
				() => ({
					...fields("mode"),
					type: "mode_change",
					mode: "plan",
					data: { approvedPlanFilePath: "approved.md", objective: BODY },
				}),
				() => callTurn("ls", "eval"),
				() => bashResult(CHECKPOINT_DETAILS),
				() => startEntry("list"),
				() => customMessage(COLLAB_PROMPT_MESSAGE_TYPE, { attribution: "user" }),
				() => customMessageEntry(SKILL_PROMPT_MESSAGE_TYPE, "user"),
			];
			const entries = builds.map(build => build());
			const index = coldMarkChanges.create(entries);
			entries.forEach((entry, position) => index.note(entry, position));
			for (const entry of entries) {
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			}
			const whole = builds.map(build => markReaderAnswers(build()));
			const wholeFromMarks = builds.map(build => answersFromMarks(build()));
			index.unknownChange();
			expect(entries.map(hasMarks)).toEqual(entries.map(() => false));
			expect(entries.map(markReaderAnswers)).toEqual(whole);
			expect(entries.map(hasMarks)).toEqual(entries.map(() => true));
			const before = store.materializations;
			expect(entries.map(answersFromMarks)).toEqual(wholeFromMarks);
			expect(store.materializations).toBe(before);
		} finally {
			store.close();
		}
	});

	// Recording the marks again runs on the read of any one of them, so an entry it refuses must be refused before any
	// of its fields is read: a reader that never looks at the field keeps its answer and does not throw.
	it("refuses to record again, without reading it, a role an announced change made a throwing getter", () => {
		using dir = TempDir.createSync("@omp-cold-mark-notices-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entry = callTurn("ls", "eval");
			expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			Object.defineProperty(messageOf(entry), "role", {
				get: () => {
					throw new Error("role read");
				},
				enumerable: true,
				configurable: true,
			});
			announce(entry);
			expect(storedPromptSummaryOf(entry)).toBeUndefined();
			expect(hasMarks(entry)).toBe(false);
		} finally {
			store.close();
		}
	});

	// The message checked must be the one the entry's `message` accessor then reads: a slot that is a getter can give
	// the check one message and the readers another.
	it("records no mark again for an entry whose message slot is a getter giving different messages", () => {
		using dir = TempDir.createSync("@omp-cold-mark-notices-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entry = callTurn("ls", "eval");
			expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			const slot = Object.getOwnPropertySymbols(entry).find(symbol => symbol.description === "omp.coldMessage");
			if (!slot) throw new Error("Expected a message slot");
			const shell: unknown = Reflect.get(entry, slot);
			const other = { role: "assistant", content: [{ type: "text", text: "other" }], timestamp: 1 };
			Object.defineProperty(other, COLD_OWNER, { value: entry, configurable: true });
			let reads = 0;
			Object.defineProperty(entry, slot, { get: () => (reads++ % 2 === 0 ? other : shell), configurable: true });
			announce(entry);
			expect(coldEvalCallMark(entry)).toBeUndefined();
			expect(hasMarks(entry)).toBe(false);
		} finally {
			store.close();
		}
	});
});

/** Plain lowercase words, as the bodies of a long session hold, so no escape changes what the fixture costs. */
function words(length: number): string {
	const text = "lorem ipsum dolor sit amet ";
	return text.repeat(Math.ceil(length / text.length)).slice(0, length);
}

/** As a session stamps each entry it writes: the `runtime` is one more small object an entry's marks measure. */
function stamped(id: string) {
	return { id, parentId: null, timestamp: TIMESTAMP, runtime: { version: "18.18.6" } };
}

function sessionTurn(step: number): SessionMessageEntry {
	return {
		...stamped(`turn-${step}`),
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: words(200) },
				{ type: "toolCall", id: `call-${step}-a`, name: "bash", arguments: { command: words(80) } },
				{ type: "toolCall", id: `call-${step}-b`, name: "bash", arguments: { command: words(80) } },
			],
			api: "anthropic-messages",
			provider: "standin",
			model: "standin-model",
			usage: {
				input: 900,
				output: 300,
				cacheRead: 2_000,
				cacheWrite: 100,
				totalTokens: 3_300,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: step,
		},
	};
}

/** One step of a long session: a turn with two `bash` calls, then the start marker and the result of each call. */
function sessionStep(step: number): SessionEntry[] {
	const entries: SessionEntry[] = [sessionTurn(step)];
	for (const call of [`call-${step}-a`, `call-${step}-b`]) {
		entries.push(
			{
				...stamped(`start-${call}`),
				type: "custom",
				customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
				data: { toolCallId: call, toolName: "bash", startedAt: step, args: { command: words(60) } },
			},
			{
				...stamped(`result-${call}`),
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: call,
					toolName: "bash",
					isError: false,
					timestamp: step,
					content: [{ type: "text", text: words(200) }],
					details: { exitCode: 0 },
				},
			},
		);
	}
	return entries;
}

/** The SparseArrayValueMap cells JSC holds after a full collection: one for each frozen array still alive. */
function sparseArrayValueMaps(): number {
	Bun.gc(true);
	return heapStats().objectTypeCounts.SparseArrayValueMap ?? 0;
}

/** The cells JSC holds after a full collection, object butterflies among them: each one the collector marks again. */
function liveCells(): number {
	Bun.gc(true);
	return heapStats().objectCount;
}

/**
 * The cells the entries of `steps` steps `build` makes hold once a load has converted them into a store of their own,
 * `prepare` run on each entry before, and the entries, which the caller keeps alive while it counts others. The store
 * is closed before the count: the records of the batch it writes would be counted with the entries.
 */
function cellsOfLoadedSteps(
	build: (step: number) => SessionEntry[],
	steps: number,
	prepare: (entry: SessionEntry) => void,
): { cells: number; entries: SessionEntry[] } {
	using dir = TempDir.createSync("@omp-cold-mark-cells-");
	const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
	const before = liveCells();
	const entries = Array.from({ length: steps }, (_, step) => build(step)).flat();
	try {
		for (const entry of entries) {
			prepare(entry);
			expect(convertToColdEntry(entry, () => store, LOADED)).toBe(true);
		}
	} finally {
		store.close();
	}
	return { cells: liveCells() - before, entries };
}

/**
 * The cells each step `build` makes holds for its tool marks, once a load has converted it: what its entries hold
 * with their marks, less what equal entries that go cold with no mark hold.
 */
function toolMarkCellsPerStep(build: (step: number) => SessionEntry[], steps: number): number {
	// Both conversions run once before, so the code each runs is compiled before either is counted.
	cellsOfLoadedSteps(build, 20, refuseMarks);
	cellsOfLoadedSteps(build, 20, () => {});
	const unmarked = cellsOfLoadedSteps(build, steps, refuseMarks);
	const marked = cellsOfLoadedSteps(build, steps, () => {});
	expect(unmarked.entries.some(hasMarks)).toBe(false);
	expect(marked.entries.every(hasMarks)).toBe(true);
	return (marked.cells - unmarked.cells) / steps;
}

/** A start marker that names no time, intent or `args`, and the result of its call, which holds the same call id. */
function plainStartStep(step: number): SessionEntry[] {
	const call = `call-${step}`;
	return [
		{
			...stamped(`start-${call}`),
			type: "custom",
			customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
			data: { toolCallId: call, toolName: "bash" },
		},
		{
			...stamped(`result-${call}`),
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: call,
				toolName: "bash",
				isError: false,
				timestamp: step,
				content: [{ type: "text", text: words(200) }],
				details: { exitCode: 0 },
			},
		},
	];
}

/** A field that is not enumerable: an entry that has one goes cold with no mark (`marksMayBeRecorded`), unchanged else. */
function refuseMarks(entry: SessionEntry): void {
	Object.defineProperty(entry, "unlisted", { value: 0 });
}

/** Whether `value`, or an object or array it holds at any depth, is a tool call block. */
function holdsToolCall(value: unknown): boolean {
	const met = new Set<object>();
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item !== "object" || item === null || met.has(item)) continue;
		met.add(item);
		if (isRecord(item) && item.type === "toolCall") return true;
		pending.push(...Object.values(item));
	}
	return false;
}

/** The `structuredClone` calls `run` makes of a value that holds a tool call: each a copy of a turn's calls. */
function toolCallClones(run: () => void): number {
	const clone = vi.spyOn(globalThis, "structuredClone");
	try {
		run();
		return clone.mock.calls.filter(([value]) => holdsToolCall(value)).length;
	} finally {
		clone.mockRestore();
	}
}

/** The strings the marks of `entry` hold, at any depth: the text it keeps in memory for them. */
function markTexts(entry: SessionEntry): string[] {
	const met = new Set<object>();
	const texts: string[] = [];
	const pending: unknown[] = COLD_ENTRY_MARKS.map(mark => Reflect.get(entry, mark));
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item === "string") texts.push(item);
		else if (typeof item === "object" && item !== null && !met.has(item)) {
			met.add(item);
			pending.push(...Object.values(item));
		}
	}
	return texts;
}

// A resume converts every older entry of a long session: each JSON text a conversion builds is a string built and
// dropped once per entry, millions of them on a long session, and each frozen array a mark keeps is one JSC cell more
// per assistant turn for as long as the session stays open.
describe("what cold-entry marks cost as a long session's entries go cold", () => {
	// A conversion serializes the entry's record once and measures once each object value it may keep in memory
	// or mark: a turn of this session has three (its usage, its runtime and its tool calls), so four calls. A
	// serialization of each key and string an entry keeps would grow with its fields instead.
	it("decides the marks of each entry of a long session with at most 4 JSON.stringify calls", () => {
		using dir = TempDir.createSync("@omp-cold-mark-cost-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entries = Array.from({ length: 200 }, (_, step) => sessionStep(step)).flat();
			const stringify = vi.spyOn(JSON, "stringify");
			const calls: number[] = [];
			try {
				for (const entry of entries) {
					const before = stringify.mock.calls.length;
					convertToColdEntry(entry, () => store, { imagesExternalized: true });
					calls.push(stringify.mock.calls.length - before);
				}
			} finally {
				stringify.mockRestore();
			}
			expect(entries.every(hasMarks)).toBe(true);
			expect(Math.max(...calls)).toBeLessThanOrEqual(4);
		} finally {
			store.close();
		}
	});

	it("keeps the tool calls marks of 1,000 turns without a SparseArrayValueMap each", () => {
		using dir = TempDir.createSync("@omp-cold-mark-cost-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const turns = Array.from({ length: 1_000 }, (_, step) => sessionTurn(step));
			const before = sparseArrayValueMaps();
			for (const turn of turns) convertToColdEntry(turn, () => store, { imagesExternalized: true });
			const after = sparseArrayValueMaps();
			expect(turns.every(turn => coldToolCallsMark(turn) !== undefined)).toBe(true);
			expect(after - before).toBeLessThan(10);
		} finally {
			store.close();
		}
	});

	// The collector marks each cell a mark holds at every full collection for as long as the session stays open, and a
	// compaction forces dozens of them: a turn's calls kept as an array of call objects cost a cell for the array and
	// one for each call, and a start kept as an object one more than the strings it holds.
	it("holds at most one heap cell for the tool marks of each cold turn and start marker", () => {
		// A step holds three entries with a tool mark: its turn and the start marker of each of its two calls. Its
		// results' marks hold no cell.
		expect(toolMarkCellsPerStep(sessionStep, 1_000) / 3).toBeLessThan(1.25);
	});

	// A start's mark keeps its call id and tool name as the strings its data held; here its call's result holds the same
	// id string, so a mark that kept them in an object of its own would cost a cell more for each call.
	it("holds no object or packed string for the mark of a start that names no time, intent or args", () => {
		expect(toolMarkCellsPerStep(plainStartStep, 3_000)).toBeLessThan(0.25);
	});

	// The marks stay in memory for as long as the session runs: a turn's calls mark holding each call's arguments, and a
	// start marker's mark holding its `args`, would keep every command a long session ran in memory twice, besides the
	// records that hold them in the store.
	it("keeps in the marks of each step of a long session its calls' ids and names alone", () => {
		using dir = TempDir.createSync("@omp-cold-mark-cost-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const steps = Array.from({ length: 50 }, (_, step) => sessionStep(step));
			for (const entry of steps.flat()) expect(convertToColdEntry(entry, () => store, LOADED)).toBe(true);
			// Each call's id and name, in the turn's mark and in its start marker's, with a few units of framing at most
			// for each of the three marks: one call's `arguments` (80 units) or `args` (60) would pass that.
			for (const [step, entries] of steps.entries()) {
				const texts = entries.flatMap(markTexts);
				const calls = [`call-${step}-a`, `call-${step}-b`];
				for (const id of calls) expect(texts.filter(text => text.includes(id))).toHaveLength(2);
				const identities = calls.reduce((sum, id) => sum + 2 * (id.length + "bash".length), 0);
				const units = texts.reduce((sum, text) => sum + text.length, 0);
				expect(units).toBeGreaterThanOrEqual(identities);
				expect(units).toBeLessThanOrEqual(identities + 3 * 8);
			}
			expect(steps.flat().map(entry => markReaderAnswers(entry))).toEqual(
				steps
					.map((_, step) => sessionStep(step))
					.flat()
					.map(entry => markReaderAnswers(entry)),
			);
		} finally {
			store.close();
		}
	});

	// A change the session announces drops the marks of the entries it names, or of every entry it noted; each turn's
	// is recorded again at its first read, from the record the store reads back frozen: a copy of the calls would be
	// one more per turn after each such change.
	it("records the dropped tool calls marks of many turns again from their records without copying the calls", () => {
		using dir = TempDir.createSync("@omp-cold-mark-cost-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const turns = Array.from({ length: 50 }, (_, step) => sessionTurn(step));
			const index = coldMarkChanges.create(turns);
			turns.forEach((turn, position) => index.note(turn, position));
			for (const turn of turns) expect(convertToColdEntry(turn, () => store, LOADED)).toBe(true);
			index.unknownChange();
			expect(turns.some(hasMarks)).toBe(false);
			const clones = toolCallClones(() => {
				for (const turn of turns) coldToolCallsMark(turn);
			});
			expect(turns.every(turn => coldToolCallsMark(turn) !== undefined)).toBe(true);
			expect(clones).toBe(0);
			expect(turns.map(markReaderAnswers)).toEqual(turns.map((_, step) => markReaderAnswers(sessionTurn(step))));
		} finally {
			store.close();
		}
	});
});

// The tool calls mark answers the readers of a cold turn's calls for as long as the turn stays cold, from the entry and
// from each copy of it (a fork, a persisted copy).
describe("a cold turn's tool calls mark", () => {
	// A mark that shared a call with the content the turn held, or that a reader could write into, would answer with
	// calls the turn never made.
	it("keeps a turn's tool calls mark when the call the turn held changes after it went cold, and through writes to a read of it", () => {
		using dir = TempDir.createSync("@omp-cold-mark-copy-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const turn = callTurn("ls");
			const content = messageOf(turn).content;
			if (!Array.isArray(content) || !isRecord(content[1]) || !isRecord(content[1].arguments)) {
				throw new Error("Expected a call block");
			}
			const call = content[1];
			const args = content[1].arguments;
			expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
			call.id = "call-2";
			args.command = "rm -rf build";
			expect(coldToolCallsMark(turn)).toEqual(callMark());
			expect(collectPendingToolCalls([turn])).toEqual(collectPendingToolCalls([callTurn("ls")]));
			const marked = coldToolCallsMark(turn)?.[1];
			if (!marked) throw new Error("Expected a call mark");
			Reflect.set(marked, "id", "call-3");
			expect(coldToolCallsMark(turn)).toEqual(callMark());
		} finally {
			store.close();
		}
	});

	// Each of the two answers for its own entry: a write either one takes must not change what the other answers.
	it("keeps a copy's tool calls mark apart from the original's, both ways", () => {
		using dir = TempDir.createSync("@omp-cold-mark-copy-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const writes: [string, (calls: readonly unknown[]) => boolean][] = [
				["an element added at its end", calls => Reflect.set(calls, calls.length, null)],
				["an element replaced", calls => Reflect.set(calls, 1, null)],
				["its length set to 0", calls => Reflect.set(calls, "length", 0)],
			];
			const reached: string[] = [];
			for (const [name, write] of writes) {
				for (const written of ["original", "copy"] as const) {
					const turn = callTurn("ls");
					expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
					const copy = copyColdEntry(turn);
					const [target, other] = written === "original" ? [turn, copy] : [copy, turn];
					const mark = coldToolCallsMark(target);
					if (!mark) throw new Error("Expected a tool calls mark");
					write(mark);
					if (!Bun.deepEquals(coldToolCallsMark(other), callMark())) {
						reached.push(`${name} on the ${written}`);
					}
				}
			}
			expect(reached).toEqual([]);
		} finally {
			store.close();
		}
	});

	// An extension can hand the session calls that share a value or hold a boxed one, which JSON writes as two values
	// and a primitive: the mark keeps neither, and the readers take the calls' arguments as the turn's record gives
	// them, as every other read of the cold turn does.
	it("answers a turn whose calls share a value and hold a boxed one as its record does", () => {
		using dir = TempDir.createSync("@omp-cold-mark-copy-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const shared = { path: "notes.txt" };
			const flag = Object.setPrototypeOf(new Boolean(false), Object.prototype);
			const first = { type: "toolCall" as const, id: "call-1", name: "read", arguments: { shared, flag } };
			const second = { type: "toolCall" as const, id: "call-2", name: "read", arguments: { shared } };
			const turn = callTurn("ls");
			messageOf(turn).content = [{ type: "text", text: BODY }, first, second];
			expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
			expect(coldToolCallsMark(turn)).toEqual([
				null,
				{ type: "toolCall", id: "call-1", name: "read" },
				{ type: "toolCall", id: "call-2", name: "read" },
			]);
			expect(markReaderAnswers(turn)).toEqual(storedReaderAnswers(turn));
			expect(markReaderAnswers(copyColdEntry(turn))).toEqual(storedReaderAnswers(turn));
		} finally {
			store.close();
		}
	});

	// A turn a load converts answers each reader from its mark as the whole turn does, on the turn and on a copy of it,
	// and a write into the calls one read gives reaches no later read.
	it("answers from the calls a loaded turn keeps as the whole turn does, and through writes to a read of them", () => {
		using dir = TempDir.createSync("@omp-cold-mark-copy-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const turn = callTurn("ls");
			expect(convertToColdEntry(turn, () => store, LOADED)).toBe(true);
			expect(markReaderAnswers(turn)).toEqual(markReaderAnswers(callTurn("ls")));
			expect(markReaderAnswers(copyColdEntry(turn))).toEqual(markReaderAnswers(callTurn("ls")));
			const marked = coldToolCallsMark(turn)?.[1];
			if (!marked) throw new Error("Expected a call mark");
			Reflect.set(marked, "id", "call-3");
			expect(coldToolCallsMark(turn)).toEqual(callMark());
		} finally {
			store.close();
		}
	});

	// A loaded turn made whole is the session's to hand out: calls a caller then gives it, and still holds, go cold
	// with the turn, and a write the caller makes after reaches neither its mark nor what its readers read back.
	it("answers the calls a caller gives a loaded turn made whole as they went cold, whatever the caller writes after", () => {
		using dir = TempDir.createSync("@omp-cold-mark-copy-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const turn = callTurn("ls");
			expect(convertToColdEntry(turn, () => store, LOADED)).toBe(true);
			expect(hydrateColdEntry(turn)).toBe(true);
			const args = { command: "pwd" };
			messageOf(turn).content = [
				{ type: "text", text: BODY },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: args },
			];
			expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
			args.command = "rm -rf build";
			expect(args.command).toBe("rm -rf build");
			expect(coldToolCallsMark(turn)).toEqual(callMark());
			expect(collectPendingToolCalls([turn])).toEqual(collectPendingToolCalls([callTurn("pwd")]));
		} finally {
			store.close();
		}
	});

	// Frozen is not unwritable: a frozen Map whose prototype a caller reset still changes through Map.prototype.set, so
	// the mark of content a caller puts in a cold turn's place keeps no object of that content, however frozen.
	it("keeps no object of frozen caller content whose builtin state stays writable", () => {
		using dir = TempDir.createSync("@omp-cold-mark-copy-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const turn = callTurn("ls");
			expect(convertToColdEntry(turn, () => store, LOADED)).toBe(true);
			const state = Object.freeze(Object.setPrototypeOf(new Map([["key", "before"]]), Object.prototype));
			const call = Object.freeze({
				type: "toolCall",
				id: "call-1",
				name: "read",
				arguments: Object.freeze({ state }),
			});
			redefine(messageOf(turn), "content", [call]);
			announce(turn);
			const marked = coldToolCallsMark(turn)?.[0];
			if (!marked) throw new Error("Expected a call mark");
			expect(marked).toEqual({ type: "toolCall", id: "call-1", name: "read" });
			expect(marked).not.toBe(call);
			expect(Object.values(marked).every(value => typeof value !== "object")).toBe(true);
		} finally {
			store.close();
		}
	});
});

/** Ids, names and intents holding each kind of unit a mark's text could take for its own framing, or cut wrongly. */
const TOOL_TEXTS = [
	"",
	"call-1",
	"a:b|c,d;e\tf",
	"units \u0000 \u0001 \u0002 \u00ff \u0100 \uffff",
	'a quote " a backslash \\ a newline \n',
	"é ß 漢字 \u2028\u2029",
	"a pair \uD83D\uDE00",
	"lone surrogates \uD800 \uDFFF",
];

const TEXT_BLOCK = { type: "text", text: BODY };

function call(block: Record<string, unknown>): Record<string, unknown> {
	return { type: "toolCall", ...block };
}

/** {@link callTurn} with a copy of `content`, which the store holds once it is cold. */
function turnOf(content: readonly unknown[]): SessionMessageEntry {
	const turn = callTurn("ls");
	messageOf(turn).content = structuredClone(content);
	return turn;
}

/** A start marker with a copy of `data`, which the store holds once it is cold. */
function startOf(data: unknown, id = "start"): CustomEntry {
	return { ...fields(id), type: "custom", customType: TOOL_EXECUTION_START_CUSTOM_TYPE, data: structuredClone(data) };
}

/**
 * Each assistant turn, a name for it, and whether it keeps a tool calls mark as it goes cold; undefined where only
 * what its readers answer is held to.
 */
const TURNS: readonly [string, readonly unknown[], boolean | undefined][] = [
	["no block", [], true],
	["no call", [TEXT_BLOCK, { type: "thinking", thinking: "plan" }], true],
	["one call", [TEXT_BLOCK, call({ id: "call-1", name: "bash", arguments: { command: "ls" } })], true],
	[
		"several calls around other blocks",
		[
			call({ id: "call-1", name: "bash", arguments: { command: "ls" } }),
			TEXT_BLOCK,
			call({ id: "call-2", name: "read", arguments: { path: "notes.md" } }),
			call({ id: "call-3", name: "bash", arguments: {} }),
			TEXT_BLOCK,
		],
		true,
	],
	[
		"calls whose ids and names hold every kind of unit",
		TOOL_TEXTS.map((text, index) =>
			call({ id: text, name: TOOL_TEXTS.at(-1 - index), arguments: { command: text } }),
		),
		true,
	],
	[
		"a call without an id, one without a name and one with neither",
		[
			call({ name: "bash", arguments: { command: "ls" } }),
			call({ id: "call-2", arguments: { command: "ls" } }),
			call({ arguments: { command: "ls" } }),
		],
		true,
	],
	["a call without arguments", [TEXT_BLOCK, call({ id: "call-1", name: "bash" })], false],
	["a call with null arguments", [TEXT_BLOCK, call({ id: "call-1", name: "bash", arguments: null })], false],
	[
		"a call whose id is a number",
		[TEXT_BLOCK, call({ id: 7, name: "bash", arguments: { command: "ls" } })],
		undefined,
	],
	["a call whose name is an array", [call({ id: "call-1", name: ["bash"], arguments: { command: "ls" } })], undefined],
];

/**
 * The `data` of start markers, each one a mark keeps: `null` for the last four, whose call id or tool name is no
 * string.
 */
const STARTS: readonly unknown[] = [
	{ toolCallId: "call-1", toolName: "bash", startedAt: TIMESTAMP },
	{ toolCallId: "call-1", toolName: "bash" },
	{ toolCallId: "call-1", toolName: "bash", startedAt: 7 },
	{ toolCallId: "call-1", toolName: "bash", startedAt: TIMESTAMP, intent: "" },
	{ toolCallId: "call-1", toolName: "bash", startedAt: TIMESTAMP, intent: 7 },
	{ toolCallId: "call-1", toolName: "bash", startedAt: TIMESTAMP, args: { command: "ls" }, intent: "list" },
	{ toolCallId: "call-1", toolName: "read", args: { path: "notes.md" } },
	{ toolCallId: "call-1", toolName: "bash", startedAt: TIMESTAMP, args: {} },
	...TOOL_TEXTS.map((text, index) => ({
		toolCallId: text,
		toolName: TOOL_TEXTS.at(-1 - index),
		startedAt: TIMESTAMP,
		intent: text,
		args: { command: text },
	})),
	{ toolCallId: 7, toolName: "bash", startedAt: TIMESTAMP },
	{ toolName: "bash", startedAt: TIMESTAMP },
	{ toolCallId: "call-1", startedAt: TIMESTAMP },
	{ toolCallId: "call-1", toolName: ["bash"], startedAt: TIMESTAMP },
];

/**
 * What every reader of a turn's calls or a marker's start answers of `entries`: each entry's calls in place and its
 * start, the mark readers of each ({@link markReaderAnswers}), and the folds over all of them in order (the restorable
 * turn and the turn tail as an open without a resume record folds them, the tool facts index, whether the last tool
 * batch started, the start times of every call and of the calls a replay asks for, the calls left pending).
 */
function toolReaderAnswers(entries: readonly SessionEntry[]) {
	const restorable = restorableTurnReducer.init();
	const tail = turnTailReducer.init();
	for (const entry of entries) {
		restorableTurnReducer.step(restorable, entry, { onPath: true });
		turnTailReducer.step(tail, entry, { onPath: true });
	}
	const facts = ToolFactsIndex.of(entries);
	const ids = [...TOOL_TEXTS, "call-2"];
	return {
		calls: entries.map(entry =>
			entry.type === "message" && entry.message.role === "assistant"
				? assistantToolCallContent(entry).map(block =>
						block?.type === "toolCall" ? { type: block.type, id: block.id, name: block.name } : null,
					)
				: undefined,
		),
		starts: entries.map(entry => {
			const start = readToolExecutionStart(entry);
			return start && { ...start };
		}),
		marks: entries.map(markReaderAnswers),
		restorable,
		tail: turnTailReducer.read(tail, 0, "fork"),
		facts: ids.map(id => facts.started(id)),
		lastBatchStarted: lastBatchStarted(entries),
		startTimes: toolExecutionStartTimes(entries),
		branchStartTimes: toolStartTimesOnBranch(entries, 0, ids),
		pending: collectPendingToolCalls(entries),
	};
}

const CONVERSIONS: readonly [string, ConvertOptions][] = [
	["converted in place", { imagesExternalized: true }],
	["loaded", LOADED],
];

// The marks keep each turn's calls and each start in a text of their own: a reader that took a field, a call or its
// place in the turn from it wrongly would restore an interrupted end with a call the turn never made, or without one
// it made, and time a replayed call from another call's start.
describe("the readers of a cold turn's calls and of a cold start marker", () => {
	for (const [conversion, options] of CONVERSIONS) {
		it(`answer turns with no, one or several calls of any id and name as the whole turns do, ${conversion}`, () => {
			using dir = TempDir.createSync("@omp-cold-mark-readers-");
			const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
			try {
				for (const [name, content, marked] of TURNS) {
					const cold = turnOf(content);
					expect(convertToColdEntry(cold, () => store, options)).toBe(true);
					if (marked !== undefined) expect([name, coldToolCallsMark(cold) !== undefined]).toEqual([name, marked]);
					const whole = toolReaderAnswers([turnOf(content)]);
					expect([name, toolReaderAnswers([cold])]).toEqual([name, whole]);
					expect([name, toolReaderAnswers([copyColdEntry(cold)])]).toEqual([name, whole]);
				}
			} finally {
				store.close();
			}
		});

		it(`answer starts of any id, name, time, intent and args as the whole markers do, ${conversion}`, () => {
			using dir = TempDir.createSync("@omp-cold-mark-readers-");
			const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
			try {
				for (const data of STARTS) {
					const cold = startOf(data);
					expect(convertToColdEntry(cold, () => store, options)).toBe(true);
					expect([data, coldToolStartMark(cold) !== undefined]).toEqual([data, true]);
					const whole = toolReaderAnswers([startOf(data)]);
					expect([data, toolReaderAnswers([cold])]).toEqual([data, whole]);
					expect([data, toolReaderAnswers([copyColdEntry(cold)])]).toEqual([data, whole]);
				}
			} finally {
				store.close();
			}
		});

		it(`answer a turn, the starts of its calls and a result folded together as the whole entries do, ${conversion}`, () => {
			using dir = TempDir.createSync("@omp-cold-mark-readers-");
			const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
			try {
				const build = (): SessionEntry[] => {
					const result = bashResult({ exitCode: 0 });
					messageOf(result).toolCallId = TOOL_TEXTS[2];
					return [
						turnOf(
							TOOL_TEXTS.map((id, index) =>
								call({ id, name: TOOL_TEXTS.at(-1 - index), arguments: { command: `run ${index}` } }),
							),
						),
						...TOOL_TEXTS.map((id, index) =>
							startOf(
								{ toolCallId: id, toolName: "bash", startedAt: TIMESTAMP, args: { command: id } },
								`start-${index}`,
							),
						),
						result,
					];
				};
				const cold = build();
				for (const entry of cold) expect(convertToColdEntry(entry, () => store, options)).toBe(true);
				expect(toolReaderAnswers(cold)).toEqual(toolReaderAnswers(build()));
			} finally {
				store.close();
			}
		});
	}
});

/**
 * One text for each kind of unit JSON counts apart, so a count off for one kind decides a value at its bound wrongly.
 */
const ESCAPE_FLAVORS = [
	"plain words",
	'a quote " and a backslash \\',
	"a tab\t, a newline\n and controls \u0000\u000b\u001f",
	"units of two and three bytes é ß 漢字 \u2028\u2029 and DEL \u007f",
	"a pair \uD83D\uDE00",
	"lone surrogates \uD800 \uDFFF \uDE00\uD83D",
];

/**
 * Each kind of unit placed where it takes `exact` past its bound in UTF-16 units, in UTF-8 bytes, or neither: a count
 * off by one unit or one byte for a kind keeps a value past its bound or drops one within it.
 */
function boundaryVariants(exact: string): string[] {
	const without = (units: number) => exact.slice(0, -units);
	return [
		exact,
		`${exact}p`,
		`${without(1)}"`,
		`${without(1)}\n`,
		`${without(1)}\u0001`,
		`${without(1)}\uDFFF`,
		`${without(6)}\uD800`,
		`${without(1)}é`,
		`${without(2)}é`,
		`${without(2)}\uD83D\uDE00`,
		`${without(4)}\uD83D\uDE00`,
	];
}

// The marks and the values a cold entry keeps in memory are bounded by the length of their JSON text: a count off by
// an escape or an encoded byte keeps one past its bound in memory, or reads one within it back from the store.
describe("cold-entry marks at their bounds, whatever the text escapes or encodes", () => {
	it("records the marks of a turn whose model's JSON text is 320 units, and none past them", () => {
		using dir = TempDir.createSync("@omp-cold-mark-plain-bound-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const recorded: boolean[] = [];
			const fits: boolean[] = [];
			for (const flavor of ESCAPE_FLAVORS) {
				const exact = flavor + "p".repeat(COLD_JSON_MAX_BYTES - JSON.stringify(flavor).length);
				for (const model of boundaryVariants(exact)) {
					const turn = callTurn("ls");
					messageOf(turn).model = model;
					expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
					recorded.push(hasMarks(turn));
					fits.push(JSON.stringify(model).length <= COLD_JSON_MAX_BYTES);
				}
			}
			expect(recorded).toEqual(fits);
			expect(fits).toContain(true);
			expect(fits).toContain(false);
		} finally {
			store.close();
		}
	});

	// A `runtime` with an unset label: its text writes the value `undefined`, which JSON leaves out with its key.
	it("records the marks of a turn whose runtime's text, an unset value written undefined, is 320 units, and none past them", () => {
		using dir = TempDir.createSync("@omp-cold-mark-plain-bound-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const text = (key: string) => `{${JSON.stringify(key)}:undefined}`;
			const recorded: boolean[] = [];
			const fits: boolean[] = [];
			for (const flavor of ESCAPE_FLAVORS) {
				const exact = flavor + "k".repeat(COLD_JSON_MAX_BYTES - text(flavor).length);
				for (const key of boundaryVariants(exact)) {
					const turn = callTurn("ls");
					redefine(turn, "runtime", { [key]: undefined });
					expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
					recorded.push(hasMarks(turn));
					fits.push(text(key).length <= COLD_JSON_MAX_BYTES);
				}
			}
			expect(recorded).toEqual(fits);
			expect(fits).toContain(true);
			expect(fits).toContain(false);
		} finally {
			store.close();
		}
	});

	it("keeps a turn's tool calls mark while its JSON text fits 1,024 bytes, and none past them", () => {
		using dir = TempDir.createSync("@omp-cold-mark-calls-bound-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const marks: unknown[] = [];
			const expected: unknown[] = [];
			for (const flavor of ESCAPE_FLAVORS) {
				const exact = flavor + padTo(COLD_TOOL_CALLS_MAX_BYTES, pad => callMark(flavor + pad));
				for (const name of boundaryVariants(exact)) {
					const turn = callTurn("ls", name);
					expect(convertToColdEntry(turn, () => store, { imagesExternalized: true })).toBe(true);
					marks.push(coldToolCallsMark(turn));
					const mark = callMark(name);
					const bytes = Buffer.byteLength(JSON.stringify(mark), "utf8");
					expected.push(bytes <= COLD_TOOL_CALLS_MAX_BYTES ? mark : undefined);
				}
			}
			expect(marks).toEqual(expected);
			expect(expected).toContain(undefined);
			expect(expected.some(mark => mark !== undefined)).toBe(true);
		} finally {
			store.close();
		}
	});

	it("keeps a start marker's mark while its start's JSON text fits 1,024 bytes, and none past them", () => {
		using dir = TempDir.createSync("@omp-cold-mark-start-bound-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const kept: boolean[] = [];
			const fits: boolean[] = [];
			for (const flavor of ESCAPE_FLAVORS) {
				const exact =
					flavor + padTo(COLD_TOOL_START_MAX_BYTES, pad => readToolExecutionStart(startEntry(flavor + pad)));
				for (const intent of boundaryVariants(exact)) {
					const start = startEntry(intent);
					expect(convertToColdEntry(start, () => store, { imagesExternalized: true })).toBe(true);
					kept.push(coldToolStartMark(start) !== undefined);
					const bytes = Buffer.byteLength(JSON.stringify(readToolExecutionStart(startEntry(intent))), "utf8");
					fits.push(bytes <= COLD_TOOL_START_MAX_BYTES);
				}
			}
			expect(kept).toEqual(fits);
			expect(fits).toContain(true);
			expect(fits).toContain(false);
		} finally {
			store.close();
		}
	});

	it("keeps an entry's small value in memory while its JSON text fits 320 bytes, and reads it back past them", () => {
		using dir = TempDir.createSync("@omp-cold-value-bound-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const resident: boolean[] = [];
			const fits: boolean[] = [];
			const read: unknown[] = [];
			const written: unknown[] = [];
			for (const flavor of ESCAPE_FLAVORS) {
				const exact = flavor + padTo(COLD_JSON_MAX_BYTES, pad => ({ note: flavor + pad }));
				for (const note of boundaryVariants(exact)) {
					const entry = customMessage("fixture-note", { details: { note } });
					expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
					resident.push(Object.getOwnPropertyDescriptor(entry, "details")?.get === undefined);
					fits.push(Buffer.byteLength(JSON.stringify({ note }), "utf8") <= COLD_JSON_MAX_BYTES);
					read.push(entry.details);
					written.push({ note });
				}
			}
			expect(resident).toEqual(fits);
			expect(fits).toContain(true);
			expect(fits).toContain(false);
			expect(read).toEqual(written);
		} finally {
			store.close();
		}
	});
});
