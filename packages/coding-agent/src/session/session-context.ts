import { type AgentMessage, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { customMessageEntryMessage, isUserRequestEntry, textContent } from "./transcript/transcript-entry";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";
import {
	canReplayRemoteCompaction,
	compactionKeptStart,
	getAnthropicCompactionPayload,
	isTurnStartEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { V2_RETAINED_MESSAGE_TOKEN_BUDGET } from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import {
	coerceServiceTierByFamily,
	type Model,
	type TextContent,
	type OpenAIResponsesHistoryPayload,
	type ProviderPayload,
	type ServiceTierByFamily,
} from "@oh-my-pi/pi-ai";
import {
	isEmptyErrorTurn,
	shouldDropTruncatedThinkingOnlyAssistant,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import {
	getLeftOutTurns,
	type LeftOutTurn,
	type LeftOutTurnsCarrier,
	markReplyLeftOut,
	type ReplyLeftOutCarrier,
	setLeftOutTurns,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isRecord, stringProperty } from "@oh-my-pi/pi-utils";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import {
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	isUserWrittenPrompt,
	liveVoiceScopeChange,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	kPersistedSessionEntryId,
	messageAfterLeftOutTurns,
	type PersistedAssistantMessage,
	PREWALK_PLAN_MESSAGE_TYPE,
	RETRY_REPLACED_TURN_ENTRY_TYPE,
	REWIND_REPORT_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
	withoutLeftOutTurns,
} from "./messages";
import {
	type ColdLiveVoiceScope,
	coldLiveVoiceScopeMark,
	coldRolloverRequestMark,
	inMemoryEntryField,
} from "./cold-message";
import { copyCompactionSummaryEntry, type Journal, setCompactionSummaryEntry } from "./compaction-summary-entry";
import {
	CONTEXT_NOTES_ENTRY_TYPE,
	contextNotesEntriesRead,
	getContextNotes,
	renderContextNotes,
} from "./context-notes";
import retainedPromptsTemplate from "../prompts/system/retained-prompts.md" with { type: "text" };
import {
	branchPath,
	type CompactionEntry,
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	type ModeChangeEntry,
	type PathFence,
	resolveSessionLeafId,
	type SessionEntry,
	type SessionMessageEntry,
} from "./session-entries";
import { pastReducerBound, positionOf, type SessionReducer } from "./session-reducers";

// #4470 crash artifacts had legacy frames (no shape metadata) with 17 frames,
// ~306k archive chars, and ~1.5M truncated chars. Current snapcompact frames
// carry shape metadata; only legacy archives with frame payload risk get this
// conservative LLM-payload guard, and transcript rendering remains intact.
const LEGACY_SNAPCOMPACT_FRAME_COUNT_GUARD = 16;
const LEGACY_SNAPCOMPACT_ARCHIVE_TEXT_GUARD = 250_000;
const LEGACY_SNAPCOMPACT_TRUNCATED_CHARS_GUARD = 1_000_000;
const SUPERSEDED_COMPACTION_SUMMARY = "[Superseded compaction summary elided after a newer compaction]";
const SUPERSEDED_COMPACTION_SHORT_SUMMARY = "Superseded compaction elided";

/**
 * Custom message type of the hidden reminder that continues a failed turn the
 * session kept in context (a rate limit or a cut stream after visible text, a
 * malformed call): pick up where that turn stopped. A rebuilt context keeps it
 * exactly while it keeps the turn the reminder follows.
 */
export const CONTINUE_REMINDER_MESSAGE_TYPE = "continue-reminder";

/**
 * Whether `message` may sit between a kept turn and its continue reminder in a
 * rebuilt context: the turn's tool results, and the context notes placed after
 * a retained assistant turn a native Anthropic summary folds.
 */
function sitsBetweenTurnAndReminder(message: AgentMessage | undefined): boolean {
	return (
		message?.role === "toolResult" || (message?.role === "custom" && message.customType === CONTEXT_NOTES_ENTRY_TYPE)
	);
}

/**
 * A stored reply as a model-context rebuild hands it out. One that failed, was stopped or was cut off (a turn a Retry,
 * a bare Resume or a drop may replace) goes out as a copy that knows the entry storing it
 * ({@link kPersistedSessionEntryId}), so those paths find that entry by id even where the text they hold differs from
 * the stored text (unmasked secrets). A reply that finished goes out as stored, and the stored message itself is never
 * written to. A display transcript hands out every reply as stored: the screen finds a reply's block by that object.
 */
function rebuiltReply(message: PersistedAssistantMessage, entryId: string): PersistedAssistantMessage {
	if (message.stopReason !== "error" && message.stopReason !== "aborted" && message.stopReason !== "length") {
		return message;
	}
	return { ...message, [kPersistedSessionEntryId]: entryId };
}

/** `turn`, without the turns a rebuild left out after it, followed by those turns: all of them in path order. */
function withTurnsLeftOutAfter(turn: LeftOutTurn): LeftOutTurn[] {
	const after = getLeftOutTurns(turn);
	if (after === undefined) return [turn];
	return [withoutLeftOutTurns(turn), ...after];
}

/**
 * `turns`, left out of a rebuilt context after one message in this order with `next` the message after them, without
 * each failed turn a retry replaced: one that an assistant turn follows (the retry's answer), past the tool results
 * paired with its calls. The live context dropped such a turn and its results before the retry asked again, so no
 * later request carried them.
 */
function turnsHeldBefore(turns: readonly LeftOutTurn[], next: AgentMessage | undefined): LeftOutTurn[] {
	const held: LeftOutTurn[] = [];
	for (let index = 0; index < turns.length;) {
		const turn = turns[index];
		let end = index + 1;
		if (turn.role === "assistant") {
			const callIds = new Set<string>();
			for (const block of turn.content) {
				if (block.type === "toolCall") callIds.add(block.id);
			}
			while (end < turns.length) {
				const result = turns[end];
				if (result.role !== "toolResult" || !callIds.has(result.toolCallId)) break;
				end++;
			}
			if ((end < turns.length ? turns[end] : next)?.role === "assistant") {
				index = end;
				continue;
			}
		}
		for (; index < end; index++) held.push(turns[index]);
	}
	return held;
}

/**
 * Whether `entry` is a request the context of an `experimental-context-rollover`
 * compaction can take from before its kept entries: a user's request, or the
 * parent's IRC message delivered while idle. A cold `custom_message` answers
 * from the mark it took as it went cold (`coldRolloverRequestMark`), so the
 * walk over the older entries on every context build reads no record back.
 */
export function isRolloverRequestEntry(entry: SessionEntry): boolean {
	if (entry.type !== "custom_message") return isUserRequestEntry(entry);
	const marked = coldRolloverRequestMark(entry);
	if (marked !== undefined) return marked;
	return (
		isUserRequestEntry(entry) ||
		(entry.customType === "irc:incoming" && isRecord(entry.details) && entry.details.fromParent === true)
	);
}

/** The change the message of the `custom_message` `entry` makes to a live voice call's scope, as its cold mark keeps it. */
export function customMessageLiveVoiceScope(entry: CustomMessageEntry): ColdLiveVoiceScope {
	const message = customMessageEntryMessage(entry);
	const change = message && liveVoiceScopeChange(message);
	return change === undefined ? "none" : change ? "open" : "closed";
}

/**
 * {@link liveVoiceScopeChange} of the message `entry` restores. A cold `custom_message` answers from the mark it took
 * as it went cold (`coldLiveVoiceScopeMark`), so the walk back from a compaction's cut reads no record back.
 */
function entryLiveVoiceScopeChange(entry: SessionEntry): boolean | undefined {
	if (entry.type === "message") return liveVoiceScopeChange(entry.message);
	if (entry.type !== "custom_message") return undefined;
	const scope = coldLiveVoiceScopeMark(entry) ?? customMessageLiveVoiceScope(entry);
	return scope === "none" ? undefined : scope === "open";
}

function hasLegacySnapcompactFrames(archive: snapcompact.Archive): boolean {
	return archive.frames.some(frame => frame.font === undefined && frame.variant === undefined);
}

function snapcompactFrameDataBytes(
	archive: snapcompact.Archive,
	resolveFrameData: BuildSessionContextOptions["resolveFrameData"],
): number {
	if (!resolveFrameData) return snapcompact.frameDataBytes(archive.frames);
	let total = 0;
	for (const frame of archive.frames) total += resolveFrameData(frame.data)?.bytes ?? frame.data.length;
	return total;
}

function hasCrashRiskSnapcompactFramePayload(
	archive: snapcompact.Archive,
	resolveFrameData: BuildSessionContextOptions["resolveFrameData"],
): boolean {
	return (
		archive.frames.length >= LEGACY_SNAPCOMPACT_FRAME_COUNT_GUARD ||
		snapcompactFrameDataBytes(archive, resolveFrameData) >= snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET
	);
}

function hasCrashRiskSnapcompactArchiveSize(archive: snapcompact.Archive): boolean {
	return (
		archive.frames.length >= LEGACY_SNAPCOMPACT_FRAME_COUNT_GUARD ||
		archive.truncatedChars >= LEGACY_SNAPCOMPACT_TRUNCATED_CHARS_GUARD ||
		(snapcompact.archiveSourceText(archive)?.length ?? 0) >= LEGACY_SNAPCOMPACT_ARCHIVE_TEXT_GUARD
	);
}

function isCrashRiskLegacySnapcompactArchive(
	archive: snapcompact.Archive,
	resolveFrameData: BuildSessionContextOptions["resolveFrameData"],
): boolean {
	return (
		hasLegacySnapcompactFrames(archive) &&
		hasCrashRiskSnapcompactFramePayload(archive, resolveFrameData) &&
		hasCrashRiskSnapcompactArchiveSize(archive)
	);
}

/** Byte budget and frame resolution for one archive's prompt blocks, as context rebuilding applies them. */
export function snapcompactHistoryBlockOptions(
	archive: snapcompact.Archive,
	options: BuildSessionContextOptions | undefined,
): snapcompact.HistoryBlockOptions {
	const resolveFrameData = options?.resolveFrameData;
	if (options?.transcript) return resolveFrameData ? { resolveFrameData } : {};
	if (isCrashRiskLegacySnapcompactArchive(archive, resolveFrameData)) {
		return { maxFrameDataBytes: 0, ...(resolveFrameData ? { resolveFrameData } : {}) };
	}
	return {
		maxFrameDataBytes: options?.maxFrameDataBytes ?? snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET,
		...(resolveFrameData ? { resolveFrameData } : {}),
	};
}

export interface SessionContext {
	messages: AgentMessage[];
	thinkingLevel?: string;
	/** Configured thinking selector (`"auto"` or a concrete level) from the latest change. */
	configuredThinkingLevel?: string;
	serviceTier?: ServiceTierByFamily;
	/** Model roles: { default: "provider/modelId", small: "provider/modelId", ... } */
	models: Record<string, string>;
	/** Names of TTSR rules that have been injected this session */
	injectedTtsrRules: string[];
	/** Active mode (e.g. "plan") or "none" if no special mode is active */
	mode: string;
	/** Mode-specific data from the last mode_change entry */
	modeData?: Record<string, unknown>;
	/**
	 * Array parallel to messages, indicating which assistant turns should
	 * have their prompt-cache misses suppressed/explained (because a model,
	 * compaction, or plan-mode transition directly preceded them).
	 * Only populated in transcript mode.
	 */
	cacheMissExplainedAt?: boolean[];
	/**
	 * A model/compaction/plan-mode reset follows the last assistant turn, so the
	 * next live turn's prompt-cache miss is explained. Only set in transcript mode.
	 */
	nextCacheMissExplained?: boolean;
}

/** Lists session model strings to try when restoring, in fallback order. */
export function getRestorableSessionModels(
	models: Readonly<Record<string, string>>,
	lastModelChangeRole: string | undefined,
): string[] {
	const defaultModel = models.default;
	if (
		!lastModelChangeRole ||
		lastModelChangeRole === "default" ||
		lastModelChangeRole === EPHEMERAL_MODEL_CHANGE_ROLE
	) {
		return defaultModel ? [defaultModel] : [];
	}

	const roleModel = stringProperty(models, lastModelChangeRole);
	if (!roleModel) return defaultModel ? [defaultModel] : [];
	if (!defaultModel || roleModel === defaultModel) return [roleModel];
	return [roleModel, defaultModel];
}

export function getLatestCompactionEntry(entries: readonly SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

export interface BuildSessionContextOptions {
	/**
	 * Build the display transcript instead of the LLM context. By default this
	 * preserves every path entry with compactions inline; set
	 * `collapseCompactedHistory` for the live TUI surface to render only the
	 * latest compacted tail.
	 */
	transcript?: boolean;
	/** In transcript mode, elide entries replaced by the latest compaction. */
	collapseCompactedHistory?: boolean;
	/**
	 * In a full transcript, emit no message before this entry: the transcript
	 * of a long session shows only its newest stored history, since reading
	 * every entry back from the store blocks the event loop for as long as the
	 * session is large. The entries before it are read for their type and
	 * mode alone. Unset, or naming no entry on the path, the transcript starts
	 * at the path's first entry.
	 */
	transcriptFromEntryId?: string;
	/**
	 * Tool calls the live agent loop is still executing. They count as paired, so a
	 * mid-turn rebuild keeps the in-flight assistant turn; the loop appends their results.
	 */
	inFlightToolCallIds?: ReadonlySet<string>;
	/** Price and resolve persisted snapcompact frame payloads on demand. */
	resolveFrameData?: (data: string) => snapcompact.LazyFrameData | undefined;
	/** Archive frame bytes the LLM context attaches: the active model's {@link snapcompact.frameDataBytesBudget}
	 *  (unset: {@link snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET}). */
	maxFrameDataBytes?: number;
	/**
	 * The model that reads this context. A compaction whose provider-native
	 * payload it cannot replay summarizes nothing for it (the stored summary is a
	 * placeholder), so the context stands on the previous boundary it can read
	 * and re-expands the history behind the unreadable one. Ignored for
	 * transcripts.
	 */
	model?: Model;
	/**
	 * Set to `false` to treat OpenAI-native compactions as unreadable and
	 * re-expand history as an incompatible model would. Neither the replacement
	 * items nor the placeholder summary are replayed. Ignored for transcripts.
	 */
	allowOpenAiNativeCompactionReplay?: boolean;
	/**
	 * Token budget for user-written prompts kept as plain text beside a snapcompact
	 * archive (`compaction.v2RetainedMessageBudget`). Unset: {@link V2_RETAINED_MESSAGE_TOKEN_BUDGET}.
	 * A compaction that saved {@link RETAINED_PROMPT_BUDGET_KEY} keeps at most that many.
	 */
	retainedMessageTokenBudget?: number;
	/**
	 * The journal the entries belong to (`SessionManager.getJournal`). Each compaction summary the build makes is linked
	 * to its compaction in that journal, for the reader of the compaction's snapcompact archive; unset, a summary is
	 * linked to none.
	 */
	journal?: Journal;
	/**
	 * The fence the path walk meets at entries the caller did not read: a `SessionManager` that read its session from
	 * a compaction's cut on passes one that throws there ({@link PathFence}).
	 */
	fence?: PathFence;
	/**
	 * The path `branchPath` would walk from the selected leaf, with each entry linked to its predecessor
	 * and each id appearing once. The build snapshots this path when its last entry is the leaf in `byId`,
	 * or when `byId` is omitted and this path is `entries` itself and ends at the selected leaf.
	 */
	branch?: readonly SessionEntry[];
}

/**
 * Compaction `preserveData` key holding the retained-prompt token budget a snapcompact
 * pass left room for under the compaction trigger, after sizing its frames.
 */
export const RETAINED_PROMPT_BUDGET_KEY = "snapcompactRetainedPromptBudget";

/** The retained-prompt budget a compaction saved, if any. */
function savedRetainedPromptBudget(preserveData: Record<string, unknown> | undefined): number | undefined {
	const budget = preserveData?.[RETAINED_PROMPT_BUDGET_KEY];
	return typeof budget === "number" && Number.isFinite(budget) ? Math.max(0, budget) : undefined;
}

/** Options for `AgentSession.buildTranscriptSessionContext` (via `SessionProviderBoundary`). */
export interface TranscriptSessionContextOptions extends Pick<
	BuildSessionContextOptions,
	"collapseCompactedHistory" | "transcriptFromEntryId"
> {
	/**
	 * Keep the unpaired tool calls of the turn the agent loop is still executing,
	 * so a mid-turn rebuild keeps them routable. Calls left unpaired by earlier
	 * turns are stripped either way. Pass while the viewed session streams.
	 */
	keepInFlightToolCalls?: boolean;
}

/**
 * Display-only marker set on transcript assistant messages whose dangling
 * `toolCall` blocks were stripped (no paired result on the resolved path —
 * failed/retried turns, results on sibling branches). The TUI renders a
 * placeholder row from it so the turn's activity never silently vanishes.
 */
export interface StrippedToolCallsMarker {
	strippedToolCalls?: number;
}

/**
 * Build the session context from entries using tree traversal.
 * If leafId is provided, walks from that entry to root.
 * Handles compaction and branch summaries along the path.
 */
function snapcompactHistoryBlocksForContext(
	archive: snapcompact.Archive | undefined,
	options: BuildSessionContextOptions | undefined,
) {
	if (!archive) return undefined;
	if (options?.transcript && options.collapseCompactedHistory) return undefined;
	return snapcompact.historyBlocks(archive, snapcompactHistoryBlockOptions(archive, options));
}

/**
 * User-written text from the summarized span `[start, end)`, kept as plain text
 * beside a snapcompact archive. The archive's frames can drop chronological middle
 * content, so these messages are read back from the session path, newest first,
 * under the V2 retained-message token budget (~4 characters per token). A prompt
 * that the archive's text edges also show verbatim can appear twice: matching it
 * against the serialized edges would need the serializer's exact section bounds.
 * The prompts render through retained-prompts.md, which labels them as user instructions and marks a cut.
 */
function retainedUserTextBlock(
	path: readonly SessionEntry[],
	start: number,
	end: number,
	maxTokens: number = V2_RETAINED_MESSAGE_TOKEN_BUDGET,
): TextContent | undefined {
	const kept: string[] = [];
	let remaining = maxTokens;
	let truncated = false;
	for (let i = end - 1; i >= start; i--) {
		const entry = path[i];
		const message =
			entry.type === "message"
				? entry.message
				: entry.type === "custom_message"
					? customMessageEntryMessage(entry)
					: undefined;
		const text = message ? userWrittenText(message)?.trim() : undefined;
		if (!text) continue;
		if (remaining <= 0) {
			truncated = true;
			break;
		}
		const tokens = Math.ceil(text.length / 4);
		if (tokens <= remaining) {
			kept.push(text);
			remaining -= tokens;
			continue;
		}
		// Cut at the budget, never inside a surrogate pair.
		const cut = remaining * 4;
		const unit = text.charCodeAt(cut - 1);
		kept.push(text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? cut - 1 : cut));
		remaining = 0;
		truncated = true;
	}
	if (kept.length === 0) return undefined;
	return { type: "text", text: prompt.render(retainedPromptsTemplate, { prompts: kept.reverse(), truncated }) };
}

/**
 * The retained-prompt block {@link buildSessionContext} will put beside a snapcompact
 * archive appended at the end of `path` that keeps entries from `firstKeptEntryId`:
 * the user prompts after the latest reset boundary and before the kept region.
 * Frame planners charge it against the room under the compaction trigger.
 */
export function pendingRetainedPromptsBlock(
	path: readonly SessionEntry[],
	firstKeptEntryId: string,
	maxTokens?: number,
): TextContent | undefined {
	let start = 0;
	let end = path.length;
	for (let i = 0; i < path.length; i++) {
		const entry = path[i];
		if (entry.type === "reset_boundary") start = i + 1;
		else if (entry.id === firstKeptEntryId) end = i;
	}
	return retainedUserTextBlock(path, start, Math.max(start, end), maxTokens);
}

/** The text of a prompt the user wrote: never agent-sent, synthetic, or excluded from context. */
function userWrittenText(message: AgentMessage): string | undefined {
	if (!isUserWrittenPrompt(message)) return undefined;
	if (message.role === "user") return textContent(message.content, "\n");
	if (message.role !== "custom") return undefined;
	// A `/skill:` prompt keeps the user's arguments, not the expanded SKILL.md body.
	return titleTextFromSkillPrompt(message) ?? textContent(message.content, "\n");
}

/** Reads validated OpenAI Responses replacement history from a compaction entry. */
export function getOpenAiRemoteCompactionPayload(
	compaction: Pick<CompactionEntry, "preserveData"> | null | undefined,
): OpenAIResponsesHistoryPayload | undefined {
	const candidate = compaction?.preserveData?.openaiRemoteCompaction;
	if (!isRecord(candidate)) return undefined;
	if (typeof candidate.provider !== "string" || candidate.provider.length === 0) return undefined;
	if (!Array.isArray(candidate.replacementHistory) || !candidate.replacementHistory.every(isRecord)) return undefined;
	return {
		type: "openaiResponsesHistory",
		provider: candidate.provider,
		items: candidate.replacementHistory,
	};
}

/** Session entries that replay as transcript messages: persisted messages and custom messages. */
export type TranscriptEntry = SessionMessageEntry | CustomMessageEntry;

export function isTranscriptEntry(entry: SessionEntry): entry is TranscriptEntry {
	return entry.type === "message" || entry.type === "custom_message";
}

/**
 * True when `message` is a not-executed synthetic tool result that `branch`
 * cannot pair: no assistant turn there emitted its tool call.
 *
 * This is the shape that got every later turn of a session refused.
 * A refused turn is not stored, but the placeholder results its
 * started calls produced were, so the stored result had no `tool_use` to pair
 * with and each later request replayed it as a bare user message.
 *
 * A result is appended directly after the assistant turn that called it, so
 * only the newest assistant turn on the branch can own this call — an older
 * one would mean the result arrived out of its turn, which is itself an
 * orphan. An empty branch has nothing to pair with either.
 *
 * `branch` is a thunk, not an array: only a synthetic result can be orphaned,
 * and every other message on the persistence path (every user turn, above all)
 * must not pay a branch lookup to be told so.
 */
export function isOrphanedSyntheticResult(branch: () => readonly SessionEntry[], message: AgentMessage): boolean {
	if (!isSyntheticToolResultMessage(message)) return false;
	const entries = branch();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		return !entry.message.content.some(block => block.type === "toolCall" && block.id === message.toolCallId);
	}
	return true;
}

/**
 * The newest compaction on `path` allowed by the replay policy and readable by
 * `model`, or null when there is none. Without a model, only the replay policy
 * applies.
 */
export function getReadableCompactionEntry(
	path: readonly SessionEntry[],
	model: Model | undefined,
	allowOpenAiNativeCompactionReplay = true,
): CompactionEntry | null {
	return readableCompactionAt(path, model, undefined, allowOpenAiNativeCompactionReplay)?.entry ?? null;
}

/** A compaction and its position on the path it was found on. */
export interface CompactionAt {
	readonly entry: CompactionEntry;
	readonly index: number;
}

/**
 * {@link getReadableCompactionEntry} with its position on `path`. `positions`, the positions on `path` of its
 * compactions oldest first (`SessionEntryIndex.branchCompactions`), spares the scan of the entries between them.
 */
export function readableCompactionAt(
	path: readonly SessionEntry[],
	model: Model | undefined,
	positions?: readonly number[],
	allowOpenAiNativeCompactionReplay = true,
): CompactionAt | null {
	const count = positions ? positions.length : path.length;
	for (let at = count - 1; at >= 0; at--) {
		const index = positions ? positions[at]! : at;
		const entry = path[index]!;
		if (entry.type !== "compaction") continue;
		if (allowOpenAiNativeCompactionReplay === false && entry.preserveData?.openaiRemoteCompaction !== undefined) {
			continue;
		}
		if (!model || canReplayRemoteCompaction(entry.preserveData, model)) return { entry, index };
	}
	return null;
}

/**
 * First raw entry replayed before `compactionIndex` in model context. Native replacement history supplies its own
 * kept turns; only entries after its snapshot replay from the branch. A partial open can begin immediately after
 * that snapshot, whose id then survives only as the first loaded entry's parent. Callers must check the model-context
 * reducer's bound before using a partial branch.
 */
export function compactionContextStart(
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIndex: number,
	providerPayload: ProviderPayload | undefined,
): number {
	const through = compaction.providerReplayThroughEntryId;
	if (providerPayload?.type !== "openaiResponsesHistory") {
		if (compaction.firstKeptEntryId !== "") return compactionKeptStart(path, compaction, compactionIndex);
		if (providerPayload?.type !== "anthropicCompaction") return compactionIndex;
	}
	if (!through) return compactionIndex;
	for (let index = compactionIndex - 1; index >= 0; index--) {
		if (path[index].id === through) return index + 1;
	}
	return path[0]?.parentId === through ? 0 : compactionIndex;
}

export function buildSessionContext(
	entries: readonly SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
	options?: BuildSessionContextOptions,
): SessionContext {
	// An explicit null or a replayed clear marker selects no active branch.
	const resolvedLeafId = leafId === undefined ? resolveSessionLeafId(entries) : leafId;
	if (resolvedLeafId === null) {
		return {
			messages: [],
			thinkingLevel: "off",
			serviceTier: undefined,
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		};
	}
	const held = options?.branch;
	const heldLeaf = held?.at(-1);
	let path: readonly SessionEntry[];
	if (
		held &&
		heldLeaf !== undefined &&
		heldLeaf.id === resolvedLeafId &&
		(byId ? byId.get(resolvedLeafId) === heldLeaf : held === entries)
	) {
		// A frame resolver can append to the manager's memo during this build.
		path = held.slice();
		if (options?.fence) {
			const first = path[0]!;
			const parentId = first.parentId;
			if (parentId && !(byId ? byId.has(parentId) : entries.some(entry => entry.id === parentId))) {
				options.fence.crossed(first);
			}
		}
	} else {
		if (!byId) {
			byId = new Map<string, SessionEntry>();
			for (const entry of entries) {
				byId.set(entry.id, entry);
			}
		}
		let leaf = byId.get(resolvedLeafId);
		if (!leaf && leafId !== undefined) {
			// An explicitly requested leaf is unavailable: use the replayed leaf, never a trailing usage marker.
			const replayedLeafId = resolveSessionLeafId(entries);
			leaf = replayedLeafId === null ? undefined : byId.get(replayedLeafId);
		}
		if (!leaf) {
			return {
				messages: [],
				thinkingLevel: "off",
				serviceTier: undefined,
				models: {},
				injectedTtsrRules: [],
				mode: "none",
			};
		}
		path = branchPath(leaf, byId, options?.fence);
	}

	// Extract settings and find compaction
	let thinkingLevel: string | undefined = "off";
	let configuredThinkingLevel: string | undefined;
	let serviceTier: ServiceTierByFamily | undefined;
	const models: Record<string, string> = {};
	let compaction: CompactionEntry | null = null;
	const injectedTtsrRulesSet = new Set<string>();
	// The last mode change on the path: only its data is read, since an older one's lies in the cold store.
	let lastModeChange: ModeChangeEntry | undefined;
	// Track whether an explicit `model_change` with role="default" has been
	// seen on this path. Once a user (or the agent itself) records an
	// explicit default, later assistant-message inference must NOT overwrite
	// it: temporary fallbacks (retry fallback, context promotion) and
	// server-side model downgrades both produce assistant messages tagged
	// with the wrong model id, which previously clobbered the user's pick on
	// resume (issue #849).
	let hasExplicitDefaultModel = false;
	// A retry-fallback hop is ephemeral: resume and revival restore the
	// pre-fallback model, so the thinking level the hop applied (a chain entry's
	// `:level` suffix, recorded as the `thinking_level_change` that directly
	// follows the hop's flagged `model_change`) must not outlive it either. When
	// the newest thinking entry is such a hop's own level, the level restored is
	// the newest one anything other than a hop set: a person's pick between two
	// hops, a restore, or the level in effect when a model change that is no hop
	// (a person's switch, a promotion, a return) accepted it.
	let restorableThinking: { thinkingLevel: string | undefined; configured: string | undefined } | undefined;
	let thinkingFromFallbackHop = false;
	let hasThinkingEntry = false;
	let previous: SessionEntry | undefined;

	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel ?? "off";
			configuredThinkingLevel = entry.configured ?? entry.thinkingLevel ?? undefined;
			hasThinkingEntry = true;
			thinkingFromFallbackHop = previous?.type === "model_change" && previous.resolvedModelIsFallback === true;
			if (!thinkingFromFallbackHop) {
				restorableThinking = { thinkingLevel, configured: configuredThinkingLevel };
			}
		} else if (entry.type === "model_change") {
			if (entry.resolvedModelIsFallback !== true) {
				restorableThinking = hasThinkingEntry ? { thinkingLevel, configured: configuredThinkingLevel } : undefined;
			}
			// New format: { model: "provider/id", role?: string }
			if (entry.model) {
				const role = entry.role ?? "default";
				// An own key: assigning a role named `__proto__` would set the map's prototype instead.
				Object.defineProperty(models, role, {
					value: entry.model,
					enumerable: true,
					writable: true,
					configurable: true,
				});
				if (role === "default") {
					hasExplicitDefaultModel = true;
				}
			}
		} else if (entry.type === "service_tier_change") {
			serviceTier = coerceServiceTierByFamily(entry.serviceTier);
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			// Legacy fallback: infer default model from assistant messages only
			// when no explicit `model_change` (role=default) entry has been
			// recorded yet. Newer sessions always record an explicit default
			// model_change at the start of the conversation, so this branch is
			// only used to keep pre-model_change sessions working.
			// Claude Code's synthetic API errors retain their placeholder model in history, not as a selection.
			if (!hasExplicitDefaultModel && entry.message.model !== "<synthetic>") {
				models.default = `${entry.message.provider}/${entry.message.model}`;
			}
		} else if (entry.type === "compaction") {
			compaction = entry;
		} else if (entry.type === "ttsr_injection") {
			// Collect injected TTSR rule names
			for (const ruleName of entry.injectedRules) {
				injectedTtsrRulesSet.add(ruleName);
			}
		} else if (entry.type === "mode_change") {
			lastModeChange = entry;
		}
		previous = entry;
	}
	if (restorableThinking && thinkingFromFallbackHop) {
		thinkingLevel = restorableThinking.thinkingLevel;
		configuredThinkingLevel = restorableThinking.configured;
	}
	// A recorded plan pause already restored the normal tools and model.
	const mode = lastModeChange === undefined || lastModeChange.mode === "plan_paused" ? "none" : lastModeChange.mode;
	const modeData = lastModeChange?.data;

	if (!options?.transcript && (options?.model || options?.allowOpenAiNativeCompactionReplay === false)) {
		compaction = getReadableCompactionEntry(path, options?.model, options?.allowOpenAiNativeCompactionReplay);
	}
	const injectedTtsrRules = Array.from(injectedTtsrRulesSet);

	// Index on the path of the latest `/clear` boundary, or -1 when none. The
	// collapsed live transcript and the model-context rebuild start emission
	// after it (see the emission branch below); the full-history export path
	// ignores it.
	const resetBoundaryIdx = path.reduce((latest, entry, i) => (entry.type === "reset_boundary" ? i : latest), -1);

	// Build messages and collect corresponding entries
	// When there's a compaction, we need to:
	// 1. Emit summary first (entry = compaction)
	// 2. Emit kept messages (from firstKeptEntryId up to compaction)
	// 3. Emit messages after compaction
	const messages: AgentMessage[] = [];
	const cacheMissExplainedAt: boolean[] = [];
	let pendingReset = false;
	let inPlanMode = false;
	let lastAssistantModel: string | undefined;

	const handleEntryResetTracking = (entry: SessionEntry) => {
		if (entry.type === "compaction") {
			pendingReset = true;
		} else if (entry.type === "model_change") {
			pendingReset = true;
		} else if (entry.type === "mode_change") {
			// A mode name too long to keep in memory reads back from the store, and is never "plan": a capped
			// transcript passes the older mode changes before its start without reading one back.
			const plan = inMemoryEntryField(entry, "mode") === "plan";
			if (plan !== inPlanMode) pendingReset = true;
			inPlanMode = plan;
		}
	};

	const trackMessageCacheState = (msg: AgentMessage): boolean => {
		if (msg.role !== "assistant") return false;
		const currentModel = `${msg.provider}/${msg.model}`;
		const modelChanged = lastAssistantModel !== undefined && lastAssistantModel !== currentModel;
		lastAssistantModel = currentModel;
		const cacheMissExplained = pendingReset || modelChanged;
		pendingReset = false;
		return cacheMissExplained;
	};

	const pushMessage = (msg: AgentMessage) => {
		messages.push(msg);
		if (!options?.transcript) return;
		cacheMissExplainedAt.push(trackMessageCacheState(msg));
	};

	// A rewind persists its report twice: as the branch_summary closing the
	// exploration branch (shown in the transcript) and as the rewind-report
	// message that follows it (the model-facing framing). Model context keeps
	// only the latter so each report reaches the provider once.
	const rewindSummaryIds = new Set<string>();
	if (!options?.transcript) {
		for (let i = 1; i < path.length; i++) {
			const entry = path[i];
			const previous = path[i - 1];
			if (
				entry.type === "custom_message" &&
				entry.customType === REWIND_REPORT_MESSAGE_TYPE &&
				previous.type === "branch_summary"
			) {
				rewindSummaryIds.add(previous.id);
			}
		}
	}

	// The notebook is injected where its own journal entry sits among the emitted messages,
	// not at index 0: a later notebook write then leaves every earlier message byte-identical,
	// so the provider's cached prefix survives a resume.
	const notes = options?.transcript ? undefined : getContextNotes(path);
	let notesAt: number | undefined;
	// Whether the latest assistant entry was left out of model context: the
	// continue reminder recorded right after a turn goes with it.
	let turnLeftOut = false;
	// Assistant entries durably marked on this branch as replaced by Retry or
	// resume, or as dropped from the live context.
	const retryReplacedEntryIds = new Set<string>();
	if (!options?.transcript) {
		for (const entry of path) {
			if (
				entry.type === "custom" &&
				entry.customType === RETRY_REPLACED_TURN_ENTRY_TYPE &&
				isRecord(entry.data) &&
				typeof entry.data.entryId === "string"
			) {
				retryReplacedEntryIds.add(entry.data.entryId);
			}
		}
	}
	const retriedToolCallIds = new Set<string>();

	// Empty error turns left out since the last message kept. The live context
	// keeps such a turn until a retry drops it, and the requests it sends
	// meanwhile carry it (its request controls, for one), so the turns ride on
	// the message before them (`getLeftOutTurns`) for the conversion to put
	// back. An assistant turn right after them answered a retry sent without them.
	// The message before them is marked as followed by a reply left out
	// (`isReplyLeftOut`): the request that got the reply ended with it.
	let leftOutTurns: LeftOutTurn[] = [];
	let replyLeftOut = false;
	const keepLeftOutTurns = () => {
		const previous = messages.at(-1);
		if (previous && (leftOutTurns.length > 0 || replyLeftOut)) {
			const carrier: AgentMessage & LeftOutTurnsCarrier & ReplyLeftOutCarrier = { ...previous };
			if (leftOutTurns.length > 0) {
				setLeftOutTurns(carrier, [...(getLeftOutTurns(previous) ?? []), ...leftOutTurns]);
			}
			if (replyLeftOut) markReplyLeftOut(carrier);
			copyCompactionSummaryEntry(carrier, previous);
			messages[messages.length - 1] = carrier;
		}
		leftOutTurns = [];
		replyLeftOut = false;
	};
	const appendMessage = (entry: SessionEntry) => {
		if (notes && entry.id === notes.entryId) notesAt = messages.length;
		handleEntryResetTracking(entry);
		if (entry.type === "message") {
			const message =
				!options?.transcript && entry.message.role === "assistant"
					? rebuiltReply(entry.message, entry.id)
					: entry.message;
			// A failed turn automatic retry replaced carries `retryRecovery` and
			// leaves model context (and manual Retry / resume durably records
			// `RETRY_REPLACED_TURN_ENTRY_TYPE`, as a live drop does with `dropped`);
			// one a later turn continued from (`continued`: a retry, a stream-stall or
			// a malformed-call continuation kept it, and the continuation succeeded)
			// stays, as it does in live context.
			if (!options?.transcript && entry.message.role === "assistant") {
				const { retryRecovery, continued } = entry.message;
				const retried = (Boolean(retryRecovery) && continued !== true) || retryReplacedEntryIds.has(entry.id);
				leftOutTurns = [];
				turnLeftOut = retried || isEmptyErrorTurn(entry.message);
				replyLeftOut = turnLeftOut && !retried;
				if (retried) {
					for (const block of entry.message.content) {
						if (block.type === "toolCall") retriedToolCallIds.add(block.id);
					}
					return;
				}
				if (message.role === "assistant" && turnLeftOut) {
					leftOutTurns.push(message);
					return;
				}
			} else if (
				!options?.transcript &&
				entry.message.role === "toolResult" &&
				retriedToolCallIds.has(entry.message.toolCallId)
			) {
				return;
			} else {
				keepLeftOutTurns();
			}
			pushMessage(message);
		} else if (entry.type === "custom_message") {
			keepLeftOutTurns();
			if (
				!options?.transcript &&
				(entry.customType === PREWALK_PLAN_MESSAGE_TYPE ||
					entry.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE ||
					entry.customType === PLAN_MODE_CONTEXT_MESSAGE_TYPE ||
					(entry.customType === CONTINUE_REMINDER_MESSAGE_TYPE && turnLeftOut))
			) {
				return;
			}
			const message = customMessageEntryMessage(entry);
			if (message) pushMessage(message);
		} else if (entry.type === "branch_summary" && entry.summary && !rewindSummaryIds.has(entry.id)) {
			keepLeftOutTurns();
			pushMessage(createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp));
		}
	};

	if (options?.transcript && !options.collapseCompactedHistory) {
		// Display transcript: every entry in chronological order. Compactions do
		// not erase prior history here — each renders inline (as a divider in the
		// TUI) at the point it fired, with any snapcompact frames re-attached so
		// the component can report them. An immediate frame-rescue replacement is
		// the same compaction point and supersedes its source entry below.
		const from =
			options.transcriptFromEntryId === undefined
				? 0
				: Math.max(
						0,
						path.findIndex(entry => entry.id === options.transcriptFromEntryId),
					);
		for (let index = 0; index < from; index++) handleEntryResetTracking(path[index]);
		for (let index = from; index < path.length; index++) {
			const entry = path[index];
			handleEntryResetTracking(entry);
			if (entry.type === "compaction") {
				const replacement = path[index + 1];
				if (
					replacement?.type === "compaction" &&
					entry.method === "snapcompact" &&
					replacement.method === "snapcompact" &&
					replacement.parentId === entry.id &&
					replacement.firstKeptEntryId === entry.firstKeptEntryId &&
					replacement.tokensBefore === entry.tokensBefore
				) {
					continue;
				}
				const active = entry.id === compaction?.id;
				const snapcompactArchive = active ? snapcompact.getPreservedArchive(entry.preserveData) : undefined;
				pushMessage(
					createCompactionSummaryMessage(
						active ? entry.summary : SUPERSEDED_COMPACTION_SUMMARY,
						entry.tokensBefore,
						entry.timestamp,
						{
							shortSummary: active ? entry.shortSummary : SUPERSEDED_COMPACTION_SHORT_SUMMARY,
							blocks: snapcompactHistoryBlocksForContext(snapcompactArchive, options),
							warning: entry.warning,
							method: entry.method,
							tokensAfter: entry.tokensAfter,
						},
					),
				);
			} else {
				appendMessage(entry);
			}
		}
	} else if (
		resetBoundaryIdx >= 0 &&
		resetBoundaryIdx > (compaction ? path.findIndex(e => e.type === "compaction" && e.id === compaction.id) : -1)
	) {
		// A `/clear` boundary durably starts emission after it — for BOTH the
		// collapsed live transcript AND the model context (non-transcript) rebuild
		// that feeds agent.replaceMessages (resume, /shake, reload, image drop).
		// Without honoring it here, those model-context rebuilds walk the full
		// persisted branch and put the pre-reset turns back into the LLM context
		// even though `/clear` reported it empty. The full-history export path
		// (`transcript && !collapseCompactedHistory`) is handled by the first
		// branch above and left untouched, so on-disk history stays recoverable.
		// When a compaction and a reset boundary interact, the later one on the
		// path wins: a boundary after the latest compaction elides that compaction
		// (and its kept tail) too, so only genuinely post-reset entries emit; a
		// boundary before the latest compaction is superseded by it (the
		// `else if (compaction)` branch below handles that case via this guard).
		for (let i = resetBoundaryIdx + 1; i < path.length; i++) {
			appendMessage(path[i]);
		}
	} else if (compaction) {
		const remotePayload = getOpenAiRemoteCompactionPayload(compaction);
		// Anthropic server compaction persists a plain-text summary plus its
		// native replay; the kept tail still comes from entries below.
		const anthropicPayload = getAnthropicCompactionPayload(compaction.preserveData);
		const providerPayload = remotePayload ?? anthropicPayload;

		// Find compaction index in path
		const compactionIdx = path.findIndex(e => e.type === "compaction" && e.id === compaction.id);

		// A natively replayed summary must not invalidate the retained tail's
		// bound thinking: the commit timestamp as historyRewriteAt would be newer
		// than the tail and strip its signatures on the next request. Predate the
		// marker before the first retained entry instead (other lanes use the
		// commit timestamp). The summary itself keeps the commit timestamp, which
		// still retires the tail's pre-compaction usage reports.
		const firstKeptIdx = path.findIndex(
			(entry, index) => index < compactionIdx && entry.id === compaction.firstKeptEntryId,
		);
		// Native replacement history supplies the model's kept turns; the collapsed display still renders the
		// stored kept region. Both replay entries appended after a native compaction's snapshot.
		const retainedStart = options?.transcript
			? compaction.firstKeptEntryId === "" && !anthropicPayload
				? compactionIdx
				: compactionKeptStart(path, compaction, compactionIdx)
			: compactionContextStart(path, compaction, compactionIdx, providerPayload);
		let historyRewriteAt: number | undefined;
		if (anthropicPayload !== undefined) {
			const keptStart = compactionKeptStart(path, compaction, compactionIdx);
			const firstRetained = path[keptStart < compactionIdx ? keptStart : compactionIdx + 1];
			// The message's own time, not the entry's: an assistant message is
			// stamped when its stream starts and saved after it ends, so a marker
			// derived from the entry would postdate that turn and strip its thinking.
			// Summaries without `exactTail` keep the entry time: thinking created
			// after them was signed against requests that stripped that turn's.
			if (firstRetained?.type === "message" && anthropicPayload.exactTail) {
				historyRewriteAt = firstRetained.message.timestamp - 1;
			} else if (firstRetained) {
				const retainedAt = new Date(firstRetained.timestamp).getTime();
				if (Number.isFinite(retainedAt)) historyRewriteAt = retainedAt - 1;
			}
		}

		// Re-attach any archived snapcompact frames so the model can keep
		// reading the archived history after every context rebuild.
		const snapcompactArchive = snapcompact.getPreservedArchive(compaction.preserveData);
		const snapcompactBlocks = snapcompactHistoryBlocksForContext(snapcompactArchive, options);
		const savedBudget = savedRetainedPromptBudget(compaction.preserveData);
		const configuredBudget = options?.retainedMessageTokenBudget ?? V2_RETAINED_MESSAGE_TOKEN_BUDGET;
		const retainedPrompts =
			snapcompactArchive && snapcompactBlocks
				? retainedUserTextBlock(
						path,
						resetBoundaryIdx + 1,
						firstKeptIdx >= 0 ? firstKeptIdx : compactionIdx,
						savedBudget === undefined ? configuredBudget : Math.min(savedBudget, configuredBudget),
					)
				: undefined;
		const compactionSummaryMsg = createCompactionSummaryMessage(
			compaction.summary,
			compaction.tokensBefore,
			compaction.timestamp,
			{
				shortSummary: compaction.shortSummary,
				providerPayload,
				blocks: snapcompactBlocks,
				retainedPrompts: retainedPrompts && [retainedPrompts],
				warning: compaction.warning,
				method: compaction.method,
				tokensAfter: compaction.tokensAfter,
				historyRewriteAt,
			},
		);
		// The archive's reader finds this compaction, in this journal, through the message or a copy that keeps its blocks.
		if (options?.journal !== undefined) {
			setCompactionSummaryEntry(compactionSummaryMsg, { journal: options.journal, entryId: compaction.id });
		}
		// A live-ended notice paired with a kept prompt belongs to the tail,
		// not to the summarized prefix. Rebuild the converter state at the cut
		// so that the kept answer (including signed thinking) replays unchanged.
		if (!options?.transcript) {
			for (let i = retainedStart - 1; i > resetBoundaryIdx; --i) {
				const change = entryLiveVoiceScopeChange(path[i]);
				if (change !== undefined) {
					if (change) compactionSummaryMsg.liveVoiceOpen = true;
					break;
				}
			}
		}
		// Agent context (non-transcript): summary first so the LLM sees the
		// compacted context before recent messages.
		if (!options?.transcript) {
			pushMessage(compactionSummaryMsg);
		}

		// Notes-backed windows do not summarize a discarded turn prefix. Recover
		// its latest authoritative request verbatim, independently of the
		// disposable tail. Parent IRC delivered while idle is persisted as a
		// custom message, while a mid-stream parent steer is a user message; both
		// are request candidates, but peer IRC remains ordinary agent context.
		// Resolve from the branch journal so repeated rollovers and resume retain
		// it too, without copying messages into compaction metadata or transcripts.
		// Attribution follows the shared turn-initiator semantics so a
		// user-invoked skill or writable-collab request is retained like an
		// ordinary one instead of being skipped for an older plain user message.
		if (
			!options?.transcript &&
			isRecord(compaction.details) &&
			compaction.details.kind === "experimental-context-rollover"
		) {
			for (let i = compactionIdx - 1; i > resetBoundaryIdx; i--) {
				const entry = path[i];
				if (!isRolloverRequestEntry(entry)) continue;
				if (i < firstKeptIdx) appendMessage(entry);
				break;
			}
		}

		if (retainedStart < compactionIdx) {
			let displayStartIdx = retainedStart;
			if (options?.transcript) {
				// `findCutPoint` may leave the collapsed display's kept region
				// mid-turn. Trim only to a new turn initiated by the user:
				// agent-authored custom messages (such as advisor notes) can
				// follow the final answer of that same turn. Keep the original
				// suffix when there is no later boundary, because the summary
				// does not include that kept content.
				for (let i = retainedStart; i < compactionIdx; i++) {
					const entry = path[i];
					if (isTurnStartEntry(entry) && (entry.type !== "custom_message" || isUserRequestEntry(entry))) {
						displayStartIdx = i;
						break;
					}
				}
			}
			for (let i = retainedStart; i < compactionIdx; i++) {
				const entry = path[i];
				if (i < displayStartIdx) {
					// Hidden assistants still consume pending resets and update the
					// previous-model state exactly as they do in the visible walk.
					handleEntryResetTracking(entry);
					if (entry.type === "message") trackMessageCacheState(entry.message);
					continue;
				}
				appendMessage(entry);
			}
		}

		// Display transcript: emit the summary at the chronological compaction
		// point (after kept messages, before post-compaction) so it stays in
		// the live region where Ctrl+O can expand it. Reset tracking fires
		// here so the first post-compaction assistant turn — not a kept
		// pre-compaction one — is marked as a cache miss.
		if (options?.transcript) handleEntryResetTracking(compaction);
		if (options?.transcript) {
			pushMessage(compactionSummaryMsg);
		}

		// Emit messages after compaction
		for (let i = compactionIdx + 1; i < path.length; i++) {
			const entry = path[i];
			appendMessage(entry);
		}
	} else {
		// No compaction - emit all messages, handle branch summaries and custom messages
		for (const entry of path) {
			appendMessage(entry);
		}
	}

	keepLeftOutTurns();

	if (notes) {
		const renderedNotes = renderContextNotes(path);
		if (renderedNotes.length > 0) {
			const sourceEntry = path.find(entry => entry.id === notes.entryId);
			if (sourceEntry) {
				// A native Anthropic compaction block must open the request, and the
				// provider folds it into a directly following retained assistant turn
				// (whose signed thinking is bound to that prefix). Nothing may precede
				// the block or split that fold, so the notes follow the summary and any
				// retained assistant turn with its tool results.
				const head = messages[0];
				let insertAt = 0;
				// The summary opens every rebuild of its window, so a notebook with no entry in the
				// kept messages starts right after it.
				if (head?.role === "compactionSummary") {
					insertAt = 1;
					if (head.providerPayload?.type === "anthropicCompaction" && messages[insertAt]?.role === "assistant") {
						insertAt++;
					}
				}
				if (notesAt !== undefined && notesAt > insertAt) insertAt = notesAt;
				// Never split an assistant turn from its tool results.
				while (messages[insertAt]?.role === "toolResult") insertAt++;
				messages.splice(
					insertAt,
					0,
					createCustomMessage(CONTEXT_NOTES_ENTRY_TYPE, renderedNotes, false, undefined, sourceEntry.timestamp),
				);
			}
		}
	}

	// Strip dangling tool_use blocks — a tool_use with no matching tool_result on the
	// resolved leaf→root path — from ANY assistant turn, not just the trailing one.
	// This happens whenever the leaf (or a branch point) lands such that an assistant
	// turn's tool results are off the selected path: its result children live on a
	// sibling branch, or it is the leaf itself (results are children below it). Left
	// in place, `transformMessages` fabricates one synthetic "aborted"/"No result
	// provided" result per dangling call, which render as phantom failed calls and
	// re-inject the failed batch into the model's
	// context — the rewind/restore loop.
	//
	// Stripping is necessary but not sufficient: a *modified* assistant turn that still
	// carries signed `thinking`/`redacted_thinking` is rejected by Anthropic — "thinking
	// blocks in the latest assistant message cannot be modified", and signed thinking
	// replayed out of its original turn shape can also fail signature validation (this
	// bites the handoff/branch-summary request). So when we rewrite a turn we also
	// neutralize its protected reasoning: drop `redactedThinking` (encrypted, no
	// plaintext to keep) and clear `thinking` signatures so the provider encoder
	// downgrades them to plain text (verified accepted by the live API), preserving the
	// visible reasoning while removing the immutability/invalid-signature hazard. Drop a
	// turn left with no content. (Live turns only qualify mid-turn: a transcript rebuild
	// while the tool still executes sees the persisted assistant turn without its result.
	// Those callers pass `inFlightToolCallIds` so the in-flight call stays visible as
	// a pending block instead of vanishing from the chat, while older abandoned calls
	// are still stripped.)
	const pairedToolResultIds = new Set<string>(options?.inFlightToolCallIds);
	for (const message of messages) {
		if (message.role === "toolResult") pairedToolResultIds.add(message.toolCallId);
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		let strippedToolCalls = 0;
		for (const block of message.content) {
			if (block.type === "toolCall" && !pairedToolResultIds.has(block.id)) strippedToolCalls++;
		}
		if (strippedToolCalls === 0) continue;
		const normalized = message.content
			.filter(
				block =>
					!(block.type === "toolCall" && !pairedToolResultIds.has(block.id)) && block.type !== "redactedThinking",
			)
			.map(block =>
				block.type === "thinking" && block.thinkingSignature ? { ...block, thinkingSignature: undefined } : block,
			);
		if (normalized.length === 0 && !options?.transcript) {
			messages.splice(i, 1);
		} else {
			const rewritten = { ...message, content: normalized };
			if (options?.transcript) {
				// Display transcript: keep the turn (even content-less) and mark
				// how many calls were dropped so the TUI renders a placeholder
				// row instead of silently erasing the turn's activity.
				(rewritten as AgentMessage & StrippedToolCallsMarker).strippedToolCalls = strippedToolCalls;
			}
			messages[i] = rewritten;
		}
	}

	// Error/abort assistant turns are transcript events, not safe assistant
	// turns to replay into the next provider request. Drop them even when a
	// later user message follows through non-context entries (`session_exit`,
	// labels, etc.); otherwise a resumed session replays a dead partial turn
	// and can spend minutes reprocessing old context before the new prompt.
	// The live context held such a turn until a retry dropped it, though, and
	// each request it sent after the turn carried it (its text and tool calls,
	// its request controls at an index that counted it): the turn and its
	// paired results ride on the message before them (`getLeftOutTurns`), and
	// the conversion puts them back only where a later turn follows them, so
	// the context never ends with or continues from the dead turn.
	// Keep the interrupted-thinking continuity pair: convertToLlm strips the
	// unsafe trailing thinking from that assistant and sends the hidden
	// continuity note instead. Keep a failed turn a later turn continued from
	// (`continued`): the turns after it pick up from it. A continue reminder
	// stays exactly while the turn before it (see `sitsBetweenTurnAndReminder`
	// for what may sit between them) is such a kept turn: after a turn this
	// rebuild leaves out (no continuation finished it, or a compaction cut it
	// off), it would ask the model to pick up from nothing.
	if (!options?.transcript) {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role === "custom" && message.customType === CONTINUE_REMINDER_MESSAGE_TYPE) {
				let turnIndex = i - 1;
				while (sitsBetweenTurnAndReminder(messages[turnIndex])) turnIndex--;
				const turn = messages[turnIndex];
				if (turn?.role !== "assistant" || turn.continued !== true) messages.splice(i, 1);
				continue;
			}
			if (message?.role !== "assistant") continue;
			if (message.stopReason !== "aborted" && message.stopReason !== "error") continue;
			if (message.continued === true) continue;
			const next = messages[i + 1];
			if (next?.role === "custom" && next.customType === INTERRUPTED_THINKING_MESSAGE_TYPE) continue;
			// A failed turn that emitted tool calls persists paired synthetic
			// tool_result placeholders after it. Dropping only the assistant would
			// strand those results with no preceding tool_use — a shape providers
			// reject — so remove the paired results alongside the turn.
			const droppedToolCallIds = new Set<string>();
			for (const block of message.content) {
				if (block.type === "toolCall") droppedToolCallIds.add(block.id);
			}
			messages.splice(i, 1);
			const removed: LeftOutTurn[] = [message];
			if (droppedToolCallIds.size > 0) {
				for (let j = messages.length - 1; j >= i; j--) {
					const candidate = messages[j];
					if (candidate?.role === "toolResult" && droppedToolCallIds.has(candidate.toolCallId)) {
						messages.splice(j, 1);
						removed.splice(1, 0, candidate);
					}
				}
			}
			// The request that got this turn ended with the message before it,
			// which carries the turn on, after the turns it carries already.
			const previous = messages[i - 1];
			if (previous) {
				const carrier: AgentMessage & LeftOutTurnsCarrier & ReplyLeftOutCarrier = { ...previous };
				// Only a reply that wrote no text and no tool call, as the provider drops it from a live request: a
				// stand-in in a written reply's place would tell the model that the turn wrote nothing.
				if (shouldDropTruncatedThinkingOnlyAssistant(message)) markReplyLeftOut(carrier);
				const turns = [...(getLeftOutTurns(previous) ?? []), ...removed.flatMap(withTurnsLeftOutAfter)];
				setLeftOutTurns(carrier, turnsHeldBefore(turns, messageAfterLeftOutTurns(messages, i - 1)));
				copyCompactionSummaryEntry(carrier, previous);
				messages[i - 1] = carrier;
			}
		}
	}

	// Heal a session whose history already carries an orphaned synthetic result:
	// a not-executed placeholder whose `tool_use` is in no assistant turn on this
	// path. A refused turn was dropped at persist time while the placeholders its
	// calls produced were stored, so every later request replayed them as bare
	// user messages — and the provider's refusal text used to be quoted inside
	// them, which made the classifier refuse the next turn too, forever.
	// Nothing below re-pairs such a result: the dangling-call pass
	// above strips unanswered calls, never unanchored results.
	//
	// The predicate is the pairing itself, so it cannot miss a case or invent
	// one: keep every result whose call is present, drop only a synthetic
	// not-executed result whose call is absent. A real tool result is never
	// synthetic, so it is never a candidate however its turn was stored.
	if (!options?.transcript) {
		const emittedToolCallIds = new Set<string>();
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "toolCall") emittedToolCallIds.add(block.id);
			}
		}
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (!isSyntheticToolResultMessage(message)) continue;
			if (emittedToolCallIds.has(message.toolCallId)) continue;
			messages.splice(i, 1);
		}
	}

	return {
		messages,
		cacheMissExplainedAt: options?.transcript ? cacheMissExplainedAt : undefined,
		nextCacheMissExplained: options?.transcript ? pendingReset : undefined,
		thinkingLevel,
		configuredThinkingLevel,
		serviceTier,
		models,
		injectedTtsrRules,
		mode,
		modeData,
	};
}

/**
 * State of {@link modelContextReducer}: the path as the context builder reads it. A fold from `init()` holds every entry
 * on the path (an entry the builder reads by place only, as a frame of its id, parent and time). A record stores it
 * bounded ({@link boundModelContext}): only the entries a context of the cut's compaction reads from before its cut.
 */
export interface ModelContextState {
	path: SessionEntry[];
	/**
	 * Where a bounded state's entries end that it kept from before its bound: every entry from this index on is whole
	 * history, and an entry before it may have been dropped. Absent while no entry was dropped.
	 */
	bound?: number;
}

function isContextEntry(entry: SessionEntry): boolean {
	return (
		entry.type === "message" ||
		entry.type === "custom_message" ||
		entry.type === "branch_summary" ||
		entry.type === "compaction" ||
		entry.type === "reset_boundary" ||
		entry.type === "thinking_level_change" ||
		entry.type === "model_change" ||
		entry.type === "service_tier_change" ||
		entry.type === "ttsr_injection" ||
		entry.type === "mode_change" ||
		(entry.type === "custom" &&
			(entry.customType === CONTEXT_NOTES_ENTRY_TYPE || entry.customType === RETRY_REPLACED_TURN_ENTRY_TYPE))
	);
}

/**
 * The entries of `path` that a context build reads for their value from before the entries a later compaction keeps:
 * the newest thinking level with the entry before it, service tier, mode and `/clear` boundary, the newest model of
 * each role, the newest assistant reply where no explicit default model names the model, every TTSR injection that
 * adds a rule name, and, after the boundary, the newest request a rollover compaction recovers, the newest valid
 * notebook revision and the newest live voice scope change where it opens a call. Where the newest thinking level is a
 * retry-fallback hop's, also the newest thinking level or model change that no hop made, with what the build reads
 * of it. Indexes into `path`.
 */
function contextValuePicks(path: readonly SessionEntry[]): Set<number> {
	const picks = new Set<number>();
	const models = new Map<string, number>();
	const rules = new Set<string>();
	let thinking = -1;
	let tier = -1;
	let mode = -1;
	let reset = -1;
	let assistant = -1;
	let explicitDefault = false;
	// The level a context restores in place of a retry-fallback hop's own: the newest thinking level no hop set, or the
	// newest model change that is no hop, which accepts the thinking level before it. The build judges a thinking level
	// a hop's by the entry right before it.
	let thinkingFromHop = false;
	let restorable = -1;
	let restorableLevel = -1;
	path.forEach((entry, index) => {
		if (entry.type === "thinking_level_change") {
			const previous = path[index - 1];
			thinking = index;
			thinkingFromHop = previous?.type === "model_change" && previous.resolvedModelIsFallback === true;
			if (!thinkingFromHop) {
				restorable = index;
				restorableLevel = -1;
			}
		} else if (entry.type === "service_tier_change") tier = index;
		else if (entry.type === "mode_change") mode = index;
		else if (entry.type === "reset_boundary") reset = index;
		else if (entry.type === "model_change") {
			if (entry.resolvedModelIsFallback !== true) {
				restorable = index;
				restorableLevel = thinking;
			}
			if (entry.model) {
				const role = entry.role ?? "default";
				models.set(role, index);
				if (role === "default") explicitDefault = true;
			}
		} else if (
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.model !== "<synthetic>"
		) {
			assistant = index;
		} else if (entry.type === "ttsr_injection" && entry.injectedRules.some(rule => !rules.has(rule))) {
			for (const rule of entry.injectedRules) rules.add(rule);
			picks.add(index);
		}
	});
	for (const index of [thinking, tier, mode, reset, ...models.values()]) if (index !== -1) picks.add(index);
	if (thinking > 0) picks.add(thinking - 1);
	if (thinkingFromHop && restorable !== -1) {
		picks.add(restorable);
		if (path[restorable]!.type === "thinking_level_change") {
			if (restorable > 0) picks.add(restorable - 1);
		} else if (restorableLevel !== -1) {
			picks.add(restorableLevel);
		}
	}
	if (!explicitDefault && assistant !== -1) picks.add(assistant);
	for (let index = path.length - 1; index > reset; index--) {
		if (isRolloverRequestEntry(path[index]!)) {
			picks.add(index);
			break;
		}
	}
	const notes = contextNotesEntriesRead(path.slice(reset + 1)).at(-1);
	if (notes && getContextNotes([notes])) picks.add(path.indexOf(notes));
	// A compaction's summary carries an open live voice call into its kept turns; a closing change reads as none.
	for (let index = path.length - 1; index > reset; index--) {
		const change = entryLiveVoiceScopeChange(path[index]!);
		if (change === undefined) continue;
		if (change) picks.add(index);
		break;
	}
	return picks;
}

const isCompaction = (entry: SessionEntry): boolean => entry.type === "compaction";

/**
 * The bounded form of `state` a record stores ({@link ModelContextState.bound}): its value picks
 * ({@link contextValuePicks}) and its last entry (by its place only, unless it is a pick: a later compaction that keeps
 * no entry names the entry before the cut as its replay-through entry), in path order, each linked to the one before
 * it, and an assistant reply as its model only. A record's cut is its compaction's kept start, so the context of that
 * compaction reads nothing else from before the cut. A state that drops nothing is stored as it is, unless it holds a
 * compaction: the fold keeps compactions as they are, record included, and a stored state holds none of them whole.
 */
function boundModelContext(state: ModelContextState): ModelContextState {
	const picks = contextValuePicks(state.path);
	const last = state.path.length - 1;
	const kept: SessionEntry[] = [];
	state.path.forEach((entry, index) => {
		const pick = picks.has(index);
		if (!pick && index !== last) return;
		const parentId = kept.at(-1)?.id ?? null;
		if (!pick) kept.push({ ...positionOf(entry), parentId });
		else if (entry.type === "message" && entry.message.role === "assistant") {
			const { provider, model } = entry.message;
			kept.push({ ...entry, parentId, message: { role: "assistant", provider, model } } as SessionEntry);
		} else kept.push({ ...entry, parentId });
	});
	if (state.bound === undefined && kept.length === state.path.length && !state.path.some(isCompaction)) return state;
	return { path: kept, bound: kept.length };
}

/**
 * Throws {@link SessionHistoryNotLoadedError} where the context build for `options` reads an entry from before the bound
 * of the bounded state `state`, as the builder chooses what it reads: a transcript; no compaction the model can replay
 * among the whole entries; a `/clear` boundary from before the bound that starts the context; a compaction whose kept
 * entry, or replay-through entry, is not among the whole entries; a snapcompact archive, beside which the build keeps
 * the user prompts from before the compaction's kept entries.
 */
function checkModelContextBound(
	path: readonly SessionEntry[],
	bound: number,
	options: BuildSessionContextOptions | undefined,
): void {
	if (options?.transcript) throw pastReducerBound(modelContextReducer, "a transcript reads every entry");
	const compaction = getReadableCompactionEntry(path, options?.model, options?.allowOpenAiNativeCompactionReplay);
	const compactionIndex = compaction ? path.indexOf(compaction) : -1;
	const reset = path.findLastIndex(entry => entry.type === "reset_boundary");
	if (reset >= 0 && reset > compactionIndex) {
		if (reset < bound - 1) throw pastReducerBound(modelContextReducer, "the context starts after a /clear boundary");
		return;
	}
	if (!compaction) {
		throw pastReducerBound(
			modelContextReducer,
			options?.allowOpenAiNativeCompactionReplay === false
				? "no compaction allowed by the replay policy"
				: options?.model
					? `no compaction ${options.model.id} can replay`
					: "no compaction",
		);
	}
	if (snapcompact.getPreservedArchive(compaction.preserveData)) {
		throw pastReducerBound(modelContextReducer, `compaction ${compaction.id} keeps user prompts from before the cut`);
	}
	const remote = getOpenAiRemoteCompactionPayload(compaction)?.items;
	const through = compaction.providerReplayThroughEntryId;
	if (remote) {
		if (!through) return;
		const throughIndex = path.findIndex(entry => entry.id === through);
		if (throughIndex === -1 || (throughIndex < compactionIndex && throughIndex + 1 < bound)) {
			throw pastReducerBound(modelContextReducer, `compaction ${compaction.id} replays from before the cut`);
		}
		return;
	}
	const keptId = compaction.firstKeptEntryId === "" ? through : compaction.firstKeptEntryId;
	if (compaction.firstKeptEntryId === "" && !getAnthropicCompactionPayload(compaction.preserveData)) return;
	if (!keptId) return;
	const start = compactionKeptStart(path, compaction, compactionIndex);
	if (start === compactionIndex || start < bound) {
		throw pastReducerBound(modelContextReducer, `compaction ${compaction.id} keeps an entry from before the cut`);
	}
}

/** {@link SessionReducer} of the model context, read with the options of {@link buildSessionContext}. */
export type ModelContextReducer = SessionReducer<
	ModelContextState,
	SessionContext,
	BuildSessionContextOptions | undefined
>;

/**
 * The model context ({@link buildSessionContext}) as a fold over the path: the thinking level, service tier, models,
 * TTSR rules, mode and messages a resume restores.
 */
export const modelContextReducer: ModelContextReducer = {
	id: "core.model-context",
	version: 4,
	scope: "path",
	retains:
		"the entries from the cut on; from before it the newest thinking level with the entry before it, service tier, " +
		"mode, /clear boundary, model of each role and inferred default model, the level a retry-fallback hop's level " +
		"gives way to, the TTSR rule names, the newest rollover request, notebook revision and opening live voice " +
		"change after the boundary, and the place of the entry before the cut",
	init: () => ({ path: [] }),
	// The state is the path in order, so each entry is linked to the one before it in the state, whatever entry its
	// own `parentId` names: a resume may link the cut's entry to a copy the state does not hold. Entries are kept as
	// they are, so a cold entry's body is not read back from the store until a build reads it.
	step(state, entry) {
		const parentId = state.path.at(-1)?.id ?? null;
		const folded = isContextEntry(entry) ? entry : positionOf(entry);
		state.path.push(folded.parentId === parentId ? folded : { ...folded, parentId });
	},
	bound: boundModelContext,
	read(state, _now, options) {
		const leaf = state.path.at(-1);
		if (state.bound !== undefined) checkModelContextBound(state.path, state.bound, options);
		return buildSessionContext(state.path, leaf?.id ?? null, undefined, options);
	},
	validate: (state): state is ModelContextState =>
		isRecord(state) &&
		Array.isArray(state.path) &&
		state.path.every(entry => isRecord(entry) && typeof entry.id === "string" && typeof entry.type === "string") &&
		(state.bound === undefined ||
			(Number.isSafeInteger(state.bound) &&
				(state.bound as number) >= 0 &&
				(state.bound as number) <= state.path.length)),
};
