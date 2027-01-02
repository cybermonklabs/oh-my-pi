import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	customMessageEntryMessage,
	isUserRequestEntry,
	liveTranscriptEntryMessage,
	textContent,
} from "./transcript/transcript-entry";
import { LIVE_TRANSCRIPT_ENTRY_TYPE } from "./transcript/messages";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";
import { diagnosticTranscriptMessage } from "./diagnostic-transcript";
import {
	getLeftOutTurns,
	type LeftOutTurn,
	messageAfterLeftOutTurns,
	retryReplacedTurn,
	turnsHeldBefore,
	withLeftOutTurns,
	withTurnsLeftOutAfter,
} from "./left-out-turns";
import {
	canReplayRemoteCompaction,
	compactionKeptIndex,
	getAnthropicCompactionPayload,
	isTurnStartEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { V2_RETAINED_MESSAGE_TOKEN_BUDGET } from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import {
	coerceServiceTierByFamily,
	type AssistantMessage,
	type Model,
	type TextContent,
	type OpenAIResponsesHistoryPayload,
	type ServiceTierByFamily,
} from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isRecord } from "@oh-my-pi/pi-utils";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import {
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	kPersistedSessionEntryId,
	isEmptyErrorTurn,
	isUserWrittenPrompt,
	liveVoiceScopeChange,
	type PersistedAssistantMessage,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	REWIND_REPORT_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import {
	type ColdLiveVoiceScope,
	coldLiveVoiceScopeMark,
	coldRolloverRequestMark,
	customMessageOpensUserTurn,
} from "./cold-message";
import {
	CONTEXT_NOTES_ENTRY_TYPE,
	type ContextNotesRevision,
	contextNotesRevisionOf,
	renderContextNotesRevision,
} from "./context-notes";
import { projectShakeBranch, SHAKE_DELTA_TYPE } from "./shake-delta";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE, isIdleCompactionMarkerInfo } from "./compaction/labels";
import { createCompactionMarker, pairedIdleCompaction } from "./transcript/idle-compaction-marker";
import { asyncJobState } from "./transcript/tool-execution";
import { isEvalStateContext } from "../eval/state";
import retainedPromptsTemplate from "../prompts/system/retained-prompts.md" with { type: "text" };
import { drainWork } from "../utils/sliced-work";
import {
	type CompactionEntry,
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	type ModeChangeEntry,
	resolveSessionLeafId,
	type SessionEntry,
	type SessionEntryLookup,
	type SessionMessageEntry,
} from "./session-entries";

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
 * Whether `entry` is a request the context of an `experimental-context-rollover` compaction can take from before its
 * kept entries: a user's request, or the parent's IRC message delivered while idle. A cold `custom_message` answers
 * from the mark it took as it went cold, so the walk over the older entries on every context build reads no record
 * back.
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

/** Whether the rollover request `entry` narrows the request before it, so a rollover replays both. */
export function isRolloverInterjection(entry: SessionEntry): boolean {
	if (entry.type === "message" && entry.message.role === "user") {
		// Parent-agent steers can be standalone assignments, not edits to a human request.
		return entry.message.steering === true && entry.message.attribution !== "agent";
	}
	// A user-invoked skill can also be queued as a steer. Unmarked custom
	// requests (including idle parent IRC and collab) still open a turn.
	const message = entry.type === "message" ? entry.message : entry.type === "custom_message" ? entry : undefined;
	return (
		message !== undefined && "details" in message && isRecord(message.details) && message.details.steering === true
	);
}

/**
 * The initiating request, always kept whole, then the newest interjections that fit `maxTokens` on their
 * own: a request larger than the budget must not crowd out the cancellation that narrows it.
 */
function fitRolloverReplay(
	request: SessionEntry | undefined,
	interjectionsOldestFirst: readonly SessionEntry[],
	maxTokens: number,
): SessionEntry[] {
	const tokens = (entry: SessionEntry) => {
		const message =
			entry.type === "message"
				? entry.message
				: entry.type === "custom_message"
					? customMessageEntryMessage(entry)
					: undefined;
		const text = message ? userWrittenText(message)?.trim() : undefined;
		return text ? Math.ceil(text.length / 4) : 0;
	};
	const kept: SessionEntry[] = [];
	let remaining = maxTokens;
	for (let i = interjectionsOldestFirst.length - 1; i >= 0 && remaining > 0; i--) {
		const cost = tokens(interjectionsOldestFirst[i]);
		if (cost > remaining) break;
		kept.push(interjectionsOldestFirst[i]);
		remaining -= cost;
	}
	kept.reverse();
	return request ? [request, ...kept] : kept;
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
	/** Whether the path records a thinking choice other than a retry-fallback hop's. */
	hasSavedThinkingEntry?: boolean;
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
	/**
	 * A bounded full transcript opens at an agent's custom message inside a run (the last reply or
	 * tool result before it is a result or a reply that called a tool), so the run's start lies
	 * before its first message: a replay shows no totals for that run. Only set when true.
	 */
	clipped?: boolean;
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

	const roleModel = models[lastModelChangeRole];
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
	/** In transcript mode, return public display copies for inspection instead of provider-private reasoning. */
	diagnosticTranscript?: boolean;
	/** In transcript mode, elide entries replaced by the latest compaction. */
	collapseCompactedHistory?: boolean;
	/**
	 * In a full transcript (`collapseCompactedHistory` unset), emit at most about this many stored
	 * messages from before the collapsed transcript's start (the latest compaction's kept region,
	 * or the entry after a later `/clear`), from a person's turn start ({@link isTurnStartEntry},
	 * not an agent's custom message), or, when none comes within twice this many, from an agent's
	 * custom message that stands between no call and its result. The collapsed transcript's own
	 * messages are always emitted. Unset or 0 emits the whole path. The live TUI sets it: drawing
	 * every stored message of a long session blocks the event loop for as long as building and
	 * painting them takes.
	 */
	transcriptHistoryMessages?: number;
	/**
	 * With `transcriptHistoryMessages`: the calls that started the background jobs still running in this
	 * process. A bounded transcript keeps its start; before it, it draws each such `task` call it would
	 * skip, the call alone out of its reply and then its stored result, so the call's card stays parked
	 * for the job's later frames however far back the call lies. A job that no call started (an agent's
	 * later turn, an agent revived after a restart) pins no call, though it can share the job id a
	 * call's saved result names.
	 */
	transcriptRunningJobs?: { readonly callIds: ReadonlySet<string> };
	/** In the interactive replay only, project finished voice turns from journal metadata. */
	includeLiveTranscript?: boolean;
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
	 * Token budget for user-written prompts kept as plain text beside a snapcompact
	 * archive (`compaction.v2RetainedMessageBudget`). Unset: {@link V2_RETAINED_MESSAGE_TOKEN_BUDGET}.
	 * A compaction that saved {@link RETAINED_PROMPT_BUDGET_KEY} keeps at most that many.
	 */
	retainedMessageTokenBudget?: number;
	/** Where the session keeps the prompts of its last build, and its count of in-place changes (`SessionManager.changeCount`). */
	retainedPrompts?: { readonly slot: RetainedPromptsSlot; readonly changeCount: number };
	/**
	 * Where the session keeps what its model-context builds read of the entries before the region their compaction
	 * keeps, and its count of in-place changes (`SessionManager.changeCount`). A build then walks the entries one by
	 * one only from that region on: each entry of a long branch walked on every build blocked the event loop. Ignored
	 * for transcripts.
	 */
	branchPrefix?: { readonly slot: BranchPrefixSlot; readonly changeCount: number };
}

/**
 * The user-written prompts beside a snapcompact archive as a session's last build read them. Each build asks for them
 * again and they lie before the cut, so without it each reads them back from the cold store.
 */
export interface RetainedPromptsSlot {
	last?: {
		readonly changeCount: number;
		readonly maxTokens: number;
		readonly start: number;
		/** The entries the walk read, up to the kept region: a shake puts another object in an edited one's place. */
		readonly read: readonly SessionEntry[];
		readonly block: TextContent | undefined;
	};
}

/** The prefixes a session's model-context builds read last ({@link BuildSessionContextOptions.branchPrefix}), newest first. */
export interface BranchPrefixSlot {
	prefixes?: BranchPrefix[];
}

/**
 * The prefixes a slot keeps. Before a compaction commits, the builds alternate between two: the branch as it stands
 * reads up to its newest compaction's kept region, and the branch with the pending compaction up to the region that one
 * keeps. With one kept, each build of the first after one of the second walks the branch again.
 */
const BRANCH_PREFIXES_KEPT = 2;

/**
 * What a model-context build reads of a path's entries before `end`. It depends on those entries alone, so a path
 * that holds `first` at 0 and `last` at `end - 1` holds the same facts there: a session's path is its entries' chain
 * of parents, which is fixed from `last` up to `first`. A shake puts an edited copy in an entry's place and changes
 * its body alone, which none of these facts read; any other change in place moves the session's change count.
 */
interface BranchPrefix {
	readonly changeCount: number;
	readonly first: SessionEntry;
	readonly last: SessionEntry;
	readonly end: number;
	/** The walk of the settings over the entries before `end`. */
	readonly settings: BranchSettings;
	/** The newest valid notebook revision before `end` and after the newest `/clear` boundary before it. */
	readonly notes: ContextNotesAt | undefined;
	/** Whether the nearest live-voice scope change in the same entries opens a call; undefined for none. */
	readonly liveVoiceOpen: boolean | undefined;
}

/** The settings a build reads from a path's entries, as a walk over them in order leaves them. */
interface BranchSettings {
	thinkingLevel: string | undefined;
	configuredThinkingLevel: string | undefined;
	serviceTier: ServiceTierByFamily | undefined;
	models: Record<string, string>;
	/** The newest compaction walked. */
	compaction: CompactionEntry | null;
	injectedTtsrRules: Set<string>;
	/** The newest mode change walked: only its data is read, since an older one's lies in the cold store. */
	lastModeChange: ModeChangeEntry | undefined;
	/**
	 * Whether an explicit `model_change` with role="default" was walked. Once a user (or the agent itself) records an
	 * explicit default, later assistant-message inference must NOT overwrite it: temporary fallbacks (retry fallback,
	 * context promotion) and server-side model downgrades both produce assistant messages tagged with the wrong model
	 * id, which previously clobbered the user's pick on resume (issue #849).
	 */
	hasExplicitDefaultModel: boolean;
	/**
	 * A retry-fallback hop is ephemeral: resume and revival restore the pre-fallback model, so the thinking level the
	 * hop applied (a chain entry's `:level` suffix) must not outlive it either. Snapshot the level in effect before the
	 * first hop; it wins unless a later change (user pick, restore, non-fallback model switch) superseded the hop's own
	 * entry. Such a change ends the snapshot, so a hop after it takes a new one. Hop entries are not saved choices:
	 * with none other recorded, the configured default applies.
	 */
	preFallbackThinking: { thinkingLevel: string | undefined; configured: string | undefined } | undefined;
	thinkingFromFallbackHop: boolean;
	hasSavedThinkingEntry: boolean;
	/** Index of the newest `/clear` boundary walked, or -1. */
	resetBoundaryIdx: number;
}

/** A notebook revision with the entry that holds it. */
interface ContextNotesAt {
	readonly revision: ContextNotesRevision;
	readonly entry: SessionEntry;
}

function initialBranchSettings(): BranchSettings {
	return {
		thinkingLevel: "off",
		configuredThinkingLevel: undefined,
		serviceTier: undefined,
		models: {},
		compaction: null,
		injectedTtsrRules: new Set(),
		lastModeChange: undefined,
		hasExplicitDefaultModel: false,
		preFallbackThinking: undefined,
		thinkingFromFallbackHop: false,
		hasSavedThinkingEntry: false,
		resetBoundaryIdx: -1,
	};
}

function copyBranchSettings(settings: BranchSettings): BranchSettings {
	return { ...settings, models: { ...settings.models }, injectedTtsrRules: new Set(settings.injectedTtsrRules) };
}

/**
 * Walk the settings of `path`'s entries from `from` to `to` into `settings`, which holds those before `from`. It may
 * pause as {@link buildBranchContextWork} does; {@link drainWork} runs it at once.
 */
function* walkBranchSettings(
	settings: BranchSettings,
	path: readonly SessionEntry[],
	from: number,
	to: number,
): Generator<void, void> {
	let previous: SessionEntry | undefined = from > 0 ? path[from - 1] : undefined;
	for (let index = from; index < to; index++) {
		if ((index - from + 1) % BUILD_PAUSE_STRIDE === 0) yield;
		const entry = path[index]!;
		if (entry.type === "thinking_level_change") {
			settings.thinkingLevel = entry.thinkingLevel ?? "off";
			settings.configuredThinkingLevel = entry.configured ?? entry.thinkingLevel ?? undefined;
			settings.thinkingFromFallbackHop =
				previous?.type === "model_change" && previous.resolvedModelIsFallback === true;
			if (!settings.thinkingFromFallbackHop) {
				settings.hasSavedThinkingEntry = true;
				settings.preFallbackThinking = undefined;
			}
		} else if (entry.type === "model_change") {
			if (entry.resolvedModelIsFallback !== true) {
				settings.preFallbackThinking = undefined;
			} else if (!settings.preFallbackThinking && settings.hasSavedThinkingEntry) {
				settings.preFallbackThinking = {
					thinkingLevel: settings.thinkingLevel,
					configured: settings.configuredThinkingLevel,
				};
			}
			// New format: { model: "provider/id", role?: string }
			if (entry.model) {
				const role = entry.role ?? "default";
				settings.models[role] = entry.model;
				if (role === "default") {
					settings.hasExplicitDefaultModel = true;
				}
			}
		} else if (entry.type === "service_tier_change") {
			settings.serviceTier = coerceServiceTierByFamily(entry.serviceTier);
		} else if (!settings.hasExplicitDefaultModel && entry.type === "message" && entry.message.role === "assistant") {
			// Legacy fallback: infer default model from assistant messages only
			// when no explicit `model_change` (role=default) entry has been
			// recorded yet. Newer sessions always record an explicit default
			// model_change at the start of the conversation, so this branch is
			// only used to keep pre-model_change sessions working.
			// Claude Code's synthetic API errors retain their placeholder model in history, not as a selection.
			if (entry.message.model !== "<synthetic>") {
				settings.models.default = `${entry.message.provider}/${entry.message.model}`;
			}
		} else if (entry.type === "compaction") {
			settings.compaction = entry;
		} else if (entry.type === "ttsr_injection") {
			// Collect injected TTSR rule names
			for (const ruleName of entry.injectedRules) {
				settings.injectedTtsrRules.add(ruleName);
			}
		} else if (entry.type === "mode_change") {
			settings.lastModeChange = entry;
		}
		if (entry.type === "reset_boundary") settings.resetBoundaryIdx = index;
		previous = entry;
	}
}

/**
 * The newest valid notebook revision among `path`'s entries from `from` to `to`, walking back from the last: none once
 * a `/clear` boundary comes first. `done` says whether the walk ended there, or ran out at `from` with nothing found.
 */
function contextNotesFrom(
	path: readonly SessionEntry[],
	from: number,
	to = path.length,
): { notes: ContextNotesAt | undefined; done: boolean } {
	for (let index = to - 1; index >= from; index--) {
		const entry = path[index]!;
		if (entry.type === "reset_boundary") return { notes: undefined, done: true };
		const revision = contextNotesRevisionOf(entry);
		if (revision) return { notes: { revision, entry }, done: true };
	}
	return { notes: undefined, done: false };
}

/** The change `entry` makes to a live voice call's scope: true opens one, false ends it, undefined for none. */
function liveVoiceChangeOf(entry: SessionEntry): boolean | undefined {
	if (entry.type === "message") return liveVoiceScopeChange(entry.message);
	if (entry.type !== "custom_message") return undefined;
	// A cold entry's mark answers without its record: this walk runs on every context build.
	const scope = coldLiveVoiceScopeMark(entry) ?? customMessageLiveVoiceScope(entry);
	return scope === "none" ? undefined : scope === "open";
}

/**
 * The facts of `path`'s entries before `end` (see {@link BranchPrefix}): `keep`'s when it holds them, else walked
 * from the longest prefix of them it holds and kept there.
 */
function branchPrefixAt(
	path: readonly SessionEntry[],
	end: number,
	keep: NonNullable<BuildSessionContextOptions["branchPrefix"]>,
): BranchPrefix {
	const prefixes = (keep.slot.prefixes ??= []);
	let base: BranchPrefix | undefined;
	for (const prefix of prefixes) {
		if (prefix.changeCount !== keep.changeCount || prefix.end > end) continue;
		if (prefix.first !== path[0] || prefix.last !== path[prefix.end - 1]) continue;
		if (!base || prefix.end > base.end) base = prefix;
	}
	if (base?.end === end) return base;
	const start = base?.end ?? 0;
	const settings = base ? copyBranchSettings(base.settings) : initialBranchSettings();
	drainWork(walkBranchSettings(settings, path, start, end));
	// The walks back below stop at the newest `/clear` boundary; the base's facts hold past `start` when none lies after it.
	const stop = Math.max(start, settings.resetBoundaryIdx + 1);
	const fromBase = base !== undefined && settings.resetBoundaryIdx < start;
	const notesWalk = contextNotesFrom(path, stop, end);
	let liveVoiceOpen: boolean | undefined;
	for (let index = end - 1; index >= stop && liveVoiceOpen === undefined; index--) {
		liveVoiceOpen = liveVoiceChangeOf(path[index]!);
	}
	const prefix: BranchPrefix = {
		changeCount: keep.changeCount,
		first: path[0]!,
		last: path[end - 1]!,
		end,
		settings,
		notes: notesWalk.done || !fromBase ? notesWalk.notes : base!.notes,
		liveVoiceOpen: liveVoiceOpen !== undefined || !fromBase ? liveVoiceOpen : base!.liveVoiceOpen,
	};
	prefixes.unshift(prefix);
	if (prefixes.length > BRANCH_PREFIXES_KEPT) prefixes.length = BRANCH_PREFIXES_KEPT;
	return prefix;
}

/**
 * Indices on `path` of the entries a model context keeps before `compaction` (at `compactionIdx`): the first it keeps
 * by its `firstKeptEntryId`, and where the kept turns it replays start. `positions` finds an entry by its id.
 */
function compactionKeptRegion(
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIdx: number,
	replaced: boolean,
	positions?: { get(id: string): number | undefined },
): { firstKeptIdx: number | undefined; retainedStart: number } {
	const anthropicPayload = getAnthropicCompactionPayload(compaction.preserveData);
	const firstKeptIdx = compactionKeptIndex(path, compactionIdx, "from", compaction.firstKeptEntryId, positions);
	const retainedStart =
		(replaced || (anthropicPayload && compaction.firstKeptEntryId === "")
			? compactionKeptIndex(path, compactionIdx, "after", compaction.providerReplayThroughEntryId, positions)
			: firstKeptIdx) ?? compactionIdx;
	return { firstKeptIdx, retainedStart };
}

/**
 * Where a model-context build of `path` stands: the compaction `model` reads, its place and its kept region, and
 * `from`, the first entry the build reads one by one. undefined with no compaction: the build reads every entry.
 * Ids are unique on a session's path, so an id is looked for from the compaction back, where its kept entries lie.
 */
function modelContextStart(
	path: readonly SessionEntry[],
	model: Model | undefined,
):
	| {
			compaction: CompactionEntry;
			compactionIdx: number;
			firstKeptIdx: number | undefined;
			retainedStart: number;
			from: number;
	  }
	| undefined {
	const at = readableCompactionAt(path, model);
	if (!at) return undefined;
	const { entry: compaction, index: compactionIdx } = at;
	const positions = {
		get(id: string): number | undefined {
			for (let index = compactionIdx - 1; index >= 0; index--) if (path[index]!.id === id) return index;
			for (let index = compactionIdx; index < path.length; index++) if (path[index]!.id === id) return index;
			return undefined;
		},
	};
	const replaced = getOpenAiRemoteCompactionPayload(compaction)?.items !== undefined;
	const { firstKeptIdx, retainedStart } = compactionKeptRegion(path, compaction, compactionIdx, replaced, positions);
	const from = Math.min(firstKeptIdx ?? compactionIdx, retainedStart, compactionIdx);
	return { compaction, compactionIdx, firstKeptIdx, retainedStart, from };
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
	"collapseCompactedHistory" | "includeLiveTranscript" | "transcriptHistoryMessages" | "transcriptRunningJobs"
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
	keep?: BuildSessionContextOptions["retainedPrompts"],
): TextContent | undefined {
	const last = keep?.slot.last;
	if (
		last &&
		last.changeCount === keep.changeCount &&
		last.maxTokens === maxTokens &&
		last.start === start &&
		(last.read.length > 0 || end <= start) &&
		last.read.every((entry, index) => path[end - last.read.length + index] === entry)
	) {
		return last.block;
	}
	const kept: string[] = [];
	let remaining = maxTokens;
	let truncated = false;
	let i = end - 1;
	for (; i >= start; i--) {
		const entry = path[i];
		// A custom message that opens no user turn holds no prompt the user wrote: a cold one says so from the mark it
		// took as it went cold, reading no record back, and this walk passes over every custom message since the reset.
		if (customMessageOpensUserTurn(entry) === false) continue;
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
	const block: TextContent | undefined =
		kept.length === 0
			? undefined
			: { type: "text", text: prompt.render(retainedPromptsTemplate, { prompts: kept.reverse(), truncated }) };
	if (keep) {
		const read = path.slice(Math.max(i, start), Math.max(end, start));
		keep.slot.last = { changeCount: keep.changeCount, maxTokens, start, read, block };
	}
	return block;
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

/**
 * The replay point for a compaction about to be appended at the end of `branch`, whose pass read the branch through
 * `readLeafId`. A provider-native result that keeps no tail (OpenAI replacement history, an Anthropic summary with an
 * empty `firstKeptEntryId`) starts its context after its replay point (see `buildSessionContext`), so `readLeafId`
 * keeps the entries that arrived during the pass. A producer's own point is kept; a pass that read through the leaf,
 * a read leaf off `branch` and any other result get none.
 */
export function replayPointKeepingUnread(
	branch: readonly Pick<SessionEntry, "id">[],
	result: Pick<CompactionEntry, "firstKeptEntryId" | "preserveData" | "providerReplayThroughEntryId">,
	readLeafId: string | undefined,
): string | undefined {
	if (result.providerReplayThroughEntryId || !readLeafId) return result.providerReplayThroughEntryId;
	const readIndex = branch.findLastIndex(entry => entry.id === readLeafId);
	if (readIndex < 0 || readIndex === branch.length - 1) return undefined;
	const keepsNoTail =
		getOpenAiRemoteCompactionPayload(result) !== undefined ||
		(result.firstKeptEntryId === "" && getAnthropicCompactionPayload(result.preserveData) !== undefined);
	return keepsNoTail ? readLeafId : undefined;
}

/** Session entries that replay as transcript messages: persisted messages and custom messages. */
export type TranscriptEntry = SessionMessageEntry | CustomMessageEntry;

export function isTranscriptEntry(entry: SessionEntry): entry is TranscriptEntry {
	return entry.type === "message" || entry.type === "custom_message";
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
): CompactionAt | null {
	const count = positions ? positions.length : path.length;
	for (let at = count - 1; at >= 0; at--) {
		const index = positions ? positions[at]! : at;
		const entry = path[index]!;
		if (entry.type !== "compaction") continue;
		if (!model || canReplayRemoteCompaction(entry.preserveData, model)) return { entry, index };
	}
	return null;
}

/** The change the message of the `custom_message` `entry` makes to a live voice call's scope, as its cold mark keeps it. */
export function customMessageLiveVoiceScope(entry: CustomMessageEntry): ColdLiveVoiceScope {
	const message = customMessageEntryMessage(entry);
	const change = message && liveVoiceScopeChange(message);
	return change === undefined ? "none" : change ? "open" : "closed";
}

/**
 * The newest compaction on `path` that `model` can read (see
 * {@link BuildSessionContextOptions.model}), or null when there is none.
 * Without a model the newest compaction is the boundary.
 */
export function getReadableCompactionEntry(
	path: readonly SessionEntry[],
	model: Model | undefined,
): CompactionEntry | null {
	return readableCompactionAt(path, model)?.entry ?? null;
}

export function buildSessionContext(
	entries: readonly SessionEntry[],
	leafId?: string | null,
	byId?: Pick<SessionEntryLookup, "get">,
	options?: BuildSessionContextOptions,
): SessionContext {
	// Build uuid index if not available
	if (!byId) {
		const map = new Map<string, SessionEntry>();
		for (const entry of entries) {
			map.set(entry.id, entry);
		}
		byId = map;
	}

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

	// Walk from leaf to root, collecting path. Corrupt/pre-fix files can contain
	// parent cycles; stop at the first repeat so session load is bounded.
	const path: SessionEntry[] = [];
	const seenPathIds = new Set<string>();
	let current: SessionEntry | undefined = leaf;
	while (current && !seenPathIds.has(current.id)) {
		seenPathIds.add(current.id);
		path.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	path.reverse();
	return buildBranchContext(options?.transcript ? path : projectShakeBranch(path), options);
}

/**
 * Custom message type of the hidden reminder that continues a failed turn (a cut stream after visible text, a malformed
 * call). The live context keeps the turn, so a rebuilt one does too, unless a compaction cut the turn off: then the
 * reminder goes, since it would ask the model to pick up from nothing.
 */
export const CONTINUE_REMINDER_MESSAGE_TYPE = "continue-reminder";

function isContinueReminder(message: AgentMessage | undefined): boolean {
	return message?.role === "custom" && message.customType === CONTINUE_REMINDER_MESSAGE_TYPE;
}

/**
 * The index of the first message from `from` on, in direction `step`, past the ones that may sit between a kept turn
 * and its reminder: the turn's tool results, and the notes a native Anthropic summary pushes past the turn it folds.
 */
function pastTurnResults(messages: readonly AgentMessage[], from: number, step: 1 | -1): number {
	let index = from;
	let message = messages[index];
	while (
		message?.role === "toolResult" ||
		(message?.role === "custom" && message.customType === CONTEXT_NOTES_ENTRY_TYPE)
	) {
		index += step;
		message = messages[index];
	}
	return index;
}

/**
 * A stored reply as model context gets it. One that failed, was stopped or was cut off goes out as a copy that knows
 * its entry, so Retry, a bare resume and a drop find the entry by id even where the context holds other text than the
 * session file (unmasked secrets).
 */
function rebuiltReply(message: AssistantMessage, entryId: string): PersistedAssistantMessage {
	if (message.stopReason !== "error" && message.stopReason !== "aborted" && message.stopReason !== "length") {
		return message;
	}
	return { ...message, [kPersistedSessionEntryId]: entryId };
}

/**
 * The path index the collapsed display transcript's emission starts at: after a `/clear`
 * boundary that follows the latest compaction, at the latest compaction's kept region, or at the
 * path's start without either. Mirrors the collapsed branch of {@link buildBranchContext} with
 * `transcript` set; that branch may still trim the kept region forward to a turn start.
 */
function collapsedTranscriptStart(
	path: readonly SessionEntry[],
	compaction: CompactionEntry | null,
	resetBoundaryIdx: number,
): number {
	const compactionIdx = compaction ? path.findLastIndex(e => e.type === "compaction" && e.id === compaction.id) : -1;
	if (resetBoundaryIdx >= 0 && resetBoundaryIdx > compactionIdx) return resetBoundaryIdx + 1;
	if (!compaction || compactionIdx < 0) return 0;
	// No entry's id is empty and an id names one entry of a path, so a compaction that keeps no tail is not searched
	// for, and its replay point is found back from the path's end: neither walks the whole path.
	if (compaction.firstKeptEntryId !== "") {
		const firstKeptIdx = path.findLastIndex(
			(entry, index) => index < compactionIdx && entry.id === compaction.firstKeptEntryId,
		);
		if (firstKeptIdx >= 0) return firstKeptIdx;
	}
	if (getAnthropicCompactionPayload(compaction.preserveData) && compaction.firstKeptEntryId === "") {
		const replayThrough = compaction.providerReplayThroughEntryId;
		const snapshotIdx = replayThrough ? path.findLastIndex(entry => entry.id === replayThrough) : -1;
		if (snapshotIdx >= 0 && snapshotIdx < compactionIdx) return snapshotIdx + 1;
	}
	return compactionIdx;
}

/**
 * Whether a bounded full transcript may start at `entry` while it still waits for a person's request: a turn start
 * ({@link isTurnStartEntry}) other than an agent's custom message. A cold custom message answers from its mark
 * ({@link customMessageOpensUserTurn}), so no record is read.
 */
function opensBoundedTranscript(entry: SessionEntry): boolean {
	return isTurnStartEntry(entry) && (entry.type !== "custom_message" || customMessageOpensUserTurn(entry) === true);
}

/**
 * The role of `entry` when it is an assistant reply or a tool result, the messages a custom message in the model's
 * context is looked past to: it stands between a call and its result when the first of them after it is a result.
 */
function replyOrResultRole(entry: SessionEntry): "assistant" | "toolResult" | undefined {
	if (entry.type !== "message") return undefined;
	const { role } = entry.message;
	return role === "assistant" || role === "toolResult" ? role : undefined;
}

/**
 * Where a full transcript bounded by {@link BuildSessionContextOptions.transcriptHistoryMessages}
 * starts: the newest entry that leaves at least `limit` stored messages before `anchor` and opens a
 * person's turn ({@link opensBoundedTranscript}); from twice `limit` on, also the newest custom message in
 * the model's context that does not stand between a call and its result (an agent that works for days
 * takes no person's request and ends no run). 0 when the path holds no such entry before `anchor`. The
 * walk reads only fields a stowed entry keeps in memory (its type, a message's role, a custom message's
 * mark and `excludeFromContext`).
 */
function boundedTranscriptStart(path: readonly SessionEntry[], anchor: number, limit: number | undefined): number {
	if (limit === undefined || !(limit > 0)) return 0;
	// Whether the first reply or tool result after the walk's position is a tool result.
	let resultNext = false;
	for (let index = anchor; index < path.length; index++) {
		const role = replyOrResultRole(path[index]);
		if (role === undefined) continue;
		resultNext = role === "toolResult";
		break;
	}
	let messages = 0;
	for (let index = anchor - 1; index >= 0; index--) {
		const entry = path[index];
		if (entry.type === "message" || entry.type === "custom_message") messages++;
		if (messages >= limit && opensBoundedTranscript(entry)) return index;
		if (messages >= 2 * limit && entry.type === "custom_message" && isTurnStartEntry(entry) && !resultNext) {
			return index;
		}
		const role = replyOrResultRole(entry);
		if (role !== undefined) resultNext = role === "toolResult";
	}
	return 0;
}

/**
 * What a bounded transcript starting at `from` draws before it for each `task` call it skips whose
 * background job still runs ({@link BuildSessionContextOptions.transcriptRunningJobs}), by path index:
 * at the reply that made the call, that reply with only the call and no usage; at the call's stored
 * result, the result. The drawn call is no request of its own: the reply's usage stays with its turn,
 * out of the totals of the run the window opens in. The window does not move back for a job, so a job
 * whose call lies far back costs its call and result, not every message since. A stowed result keeps
 * its call id and tool name in memory but not its details, so the walk reads the details, a record
 * read back from the store, only of a call whose job runs, and the content only of the reply before
 * such a result. Nothing is walked while no job runs.
 */
function runningJobHeads(
	path: readonly SessionEntry[],
	from: number,
	running: BuildSessionContextOptions["transcriptRunningJobs"],
): Map<number, AgentMessage> | undefined {
	if (from === 0 || !running || running.callIds.size === 0) return undefined;
	let heads: Map<number, AgentMessage> | undefined;
	for (let index = 0; index < from; index++) {
		const entry = path[index];
		if (entry.type !== "message") continue;
		const result = entry.message;
		if (result.role !== "toolResult" || result.toolName !== "task") continue;
		if (!running.callIds.has(result.toolCallId)) continue;
		if (asyncJobState(result.details) !== "running") continue;
		// The reply that made the call: the newest reply before its result.
		for (let back = index - 1; back >= 0; back--) {
			const before = path[back];
			if (before.type !== "message" || before.message.role !== "assistant") continue;
			const reply = before.message;
			const call = reply.content.find(block => block.type === "toolCall" && block.id === result.toolCallId);
			if (call) {
				heads ??= new Map();
				const drawn = heads.get(back);
				const calls = drawn?.role === "assistant" ? [...drawn.content, call] : [call];
				const usage = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};
				heads.set(back, { ...reply, content: calls, usage });
				heads.set(index, result);
			}
			break;
		}
	}
	return heads;
}

/**
 * Where the full display transcript bounded to `historyMessages` stored messages
 * ({@link BuildSessionContextOptions.transcriptHistoryMessages}) starts on `path`: the window a chat that shows
 * compacted history inline draws. A running job does not move it ({@link runningJobHeads}).
 */
export function displayWindowStart(path: readonly SessionEntry[], historyMessages: number): number {
	const compactionIdx = path.findLastIndex(entry => entry.type === "compaction");
	const latest = path[compactionIdx];
	const compaction = latest?.type === "compaction" ? latest : null;
	// Only a `/clear` after the latest compaction moves the collapsed transcript's start, so the walk stops there.
	let resetBoundaryIdx = -1;
	for (let index = path.length - 1; index > compactionIdx; index--) {
		if (path[index]!.type === "reset_boundary") {
			resetBoundaryIdx = index;
			break;
		}
	}
	return boundedTranscriptStart(path, collapsedTranscriptStart(path, compaction, resetBoundaryIdx), historyMessages);
}

/**
 * Whether a bounded transcript that starts at `from` opens inside a run: at an agent's custom
 * message whose last reply or tool result before it is a result, or a reply that called a tool.
 * Reads only a message's role and `stopReason`, which a stowed entry keeps in memory.
 */
function opensInsideRun(path: readonly SessionEntry[], from: number): boolean {
	const entry = path[from];
	if (entry?.type !== "custom_message" || opensBoundedTranscript(entry)) return false;
	for (let index = from - 1; index >= 0; index--) {
		const before = path[index];
		const role = replyOrResultRole(before);
		if (role === undefined) continue;
		if (role === "toolResult") return true;
		return (
			before.type === "message" && before.message.role === "assistant" && before.message.stopReason === "toolUse"
		);
	}
	return false;
}

/** Build messages from an ordered branch: original entries for a transcript, projected entries for model context. */
export function buildBranchContext(
	path: readonly SessionEntry[],
	options?: BuildSessionContextOptions,
): SessionContext {
	return drainWork(buildBranchContextWork(path, options));
}

/**
 * Entries or messages {@link buildBranchContextWork} walks between two points where it may pause: a pause costs a
 * step of the walk, so the sync build ({@link buildBranchContext}) does not pay one per entry.
 */
const BUILD_PAUSE_STRIDE = 32;

/**
 * {@link buildBranchContext} as work run in slices (`utils/sliced-work.ts`): it may pause between entries of its walks,
 * so a build over a whole transcript, whose cold entries each parse their record, leaves the event loop its turns.
 * Fields are read as the walk reaches them: a caller that runs the loop between slices keeps what it reads of one
 * moment.
 */
export function* buildBranchContextWork(
	path: readonly SessionEntry[],
	options?: BuildSessionContextOptions,
): Generator<void, SessionContext> {
	let steps = 0;
	// A model-context build with the session's slot finds its compaction first, then reads the entries one by one only
	// from the region that compaction keeps; what it reads of the entries before comes from the slot.
	const keep = options?.transcript ? undefined : options?.branchPrefix;
	const start = keep ? modelContextStart(path, options?.model) : undefined;
	const prefix = keep && start && start.from > 0 ? branchPrefixAt(path, start.from, keep) : undefined;
	// The first entry this build reads one by one.
	const from = prefix?.end ?? 0;

	// Extract settings and find compaction
	const settings = prefix ? copyBranchSettings(prefix.settings) : initialBranchSettings();
	yield* walkBranchSettings(settings, path, from, path.length);
	let { thinkingLevel, configuredThinkingLevel, compaction } = settings;
	const { serviceTier, models, lastModeChange, preFallbackThinking } = settings;
	if (preFallbackThinking && settings.thinkingFromFallbackHop) {
		thinkingLevel = preFallbackThinking.thinkingLevel;
		configuredThinkingLevel = preFallbackThinking.configured;
	} else if (!settings.hasSavedThinkingEntry) {
		thinkingLevel = "off";
		configuredThinkingLevel = undefined;
	}
	const hasSavedThinkingEntry = settings.hasSavedThinkingEntry;
	// A recorded plan pause already restored the normal tools and model.
	const mode = lastModeChange === undefined || lastModeChange.mode === "plan_paused" ? "none" : lastModeChange.mode;
	const modeData = lastModeChange?.data;

	if (start) {
		compaction = start.compaction;
	} else if (options?.model && !options.transcript) {
		compaction = getReadableCompactionEntry(path, options.model);
	}
	const injectedTtsrRules = Array.from(settings.injectedTtsrRules);

	// Index on the path of the latest `/clear` boundary, or -1 when none. The
	// collapsed live transcript and the model-context rebuild start emission
	// after it (see the emission branch below); the full-history export path
	// ignores it.
	const resetBoundaryIdx = settings.resetBoundaryIdx;

	// Build messages and collect corresponding entries
	// When there's a compaction, we need to:
	// 1. Emit summary first (entry = compaction)
	// 2. Emit kept messages (from firstKeptEntryId up to compaction)
	// 3. Emit messages after compaction
	const messages: AgentMessage[] = [];
	const cacheMissExplainedAt: boolean[] = [];
	let pendingReset = false;
	let currentMode = "none";
	let lastAssistantModel: string | undefined;

	const handleEntryResetTracking = (entry: SessionEntry) => {
		if (entry.type === "compaction") {
			pendingReset = true;
		} else if (entry.type === "model_change") {
			pendingReset = true;
		} else if (entry.type === "mode_change") {
			const isPlanTransition = (entry.mode === "plan") !== (currentMode === "plan");
			if (isPlanTransition) {
				pendingReset = true;
			}
			currentMode = entry.mode;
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
		// A pair before `from` closes a branch whose summary this build does not emit.
		for (let i = Math.max(1, from); i < path.length; i++) {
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
	let notesAt: number | undefined;
	let notesSource: ContextNotesAt | undefined;
	if (!options?.transcript) {
		const walk = contextNotesFrom(path, from);
		notesSource = walk.done ? walk.notes : prefix?.notes;
	}
	const notes = notesSource?.revision;

	const replacedEntryIds = new Set<string>();
	const replacedToolCallIds = new Set<string>();
	// Hook context right after the results of a dropped turn left the live context with them. The turn's mark follows all
	// of these, so a message behind it is none.
	let afterReplacedResult = false;
	if (!options?.transcript) {
		// A turn's mark follows the turn, so a mark before `from` names a turn this build does not emit.
		for (let i = from; i < path.length; i++) {
			const replaced = retryReplacedTurn(path[i]!);
			if (replaced) replacedEntryIds.add(replaced.entryId);
		}
	}
	const leaveOutAfter = (index: number, turns: readonly LeftOutTurn[]) => {
		const message = messages[index];
		if (message) messages[index] = withLeftOutTurns(message, [...(getLeftOutTurns(message) ?? []), ...turns]);
	};

	const appendMessage = (entry: SessionEntry) => {
		if (notes && entry.id === notes.entryId) notesAt = messages.length;
		handleEntryResetTracking(entry);
		const followsReplacedResult = afterReplacedResult;
		if (entry.type === "message" || entry.type === "custom_message" || retryReplacedTurn(entry)) {
			afterReplacedResult = false;
		}
		if (entry.type === "message") {
			if (options?.transcript) {
				pushMessage(entry.message);
			} else if (entry.message.role === "assistant") {
				replacedToolCallIds.clear();
				const { retryRecovery, continued, stopReason, errorRequiresCompaction } = entry.message;
				if (
					(retryRecovery && continued !== true) ||
					replacedEntryIds.has(entry.id) ||
					(stopReason === "error" && errorRequiresCompaction === true)
				) {
					for (const block of entry.message.content) {
						if (block.type === "toolCall") replacedToolCallIds.add(block.id);
					}
					return;
				}
				const reply = rebuiltReply(entry.message, entry.id);
				if (isEmptyErrorTurn(reply)) leaveOutAfter(messages.length - 1, [reply]);
				else pushMessage(reply);
			} else if (entry.message.role === "toolResult" && replacedToolCallIds.has(entry.message.toolCallId)) {
				afterReplacedResult = true;
			} else if (
				!(followsReplacedResult && entry.message.role === "developer" && entry.message.attribution === "agent")
			) {
				pushMessage(entry.message);
			}
		} else if (entry.type === "custom_message") {
			if (
				!options?.transcript &&
				(entry.customType === PREWALK_PLAN_MESSAGE_TYPE ||
					entry.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE ||
					entry.customType === PLAN_MODE_CONTEXT_MESSAGE_TYPE)
			) {
				return;
			}
			if (entry.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE && isIdleCompactionMarkerInfo(entry.details)) {
				// The compaction commit can append a hidden eval snapshot before the old marker.
				const index = messages.length - (isEvalStateContext(messages.at(-1)) ? 2 : 1);
				const summary = messages[index];
				if (summary?.role === "compactionSummary") {
					const idle = pairedIdleCompaction(summary, entry.details);
					if (idle) {
						messages[index] = { ...summary, idle };
						return;
					}
				}
			}
			const message = customMessageEntryMessage(entry);
			if (message) pushMessage(message);
		} else if (options?.transcript && entry.type === "custom") {
			if (
				entry.customType === SHAKE_DELTA_TYPE &&
				isRecord(entry.data) &&
				isIdleCompactionMarkerInfo(entry.data.marker)
			) {
				pushMessage(createCompactionMarker(entry.data.marker, entry.timestamp));
			} else if (options.includeLiveTranscript && entry.customType === LIVE_TRANSCRIPT_ENTRY_TYPE) {
				const message = liveTranscriptEntryMessage(entry.data, entry.timestamp);
				if (message) pushMessage(message);
			}
		} else if (entry.type === "branch_summary" && entry.summary && !rewindSummaryIds.has(entry.id)) {
			pushMessage(createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp));
		}
	};

	let clipped = false;
	if (options?.transcript && !options.collapseCompactedHistory) {
		// Display transcript: every entry in chronological order. Compactions do
		// not erase prior history here — each renders inline (as a divider in the
		// TUI) at the point it fired, with any snapcompact frames re-attached so
		// the component can report them. An immediate frame-rescue replacement is
		// the same compaction point and supersedes its source entry below.
		// A bounded transcript (`transcriptHistoryMessages`) skips the oldest turns; of a skipped call
		// whose background job still runs it draws the call and its result alone. The skipped entries
		// still drive the cache-miss tracking, so the emitted messages carry the markers the whole path
		// gives them.
		const from = boundedTranscriptStart(
			path,
			collapsedTranscriptStart(path, compaction, resetBoundaryIdx),
			options.transcriptHistoryMessages,
		);
		const heads = runningJobHeads(path, from, options.transcriptRunningJobs);
		clipped = from > 0 && opensInsideRun(path, from);
		for (let index = 0; index < from; index++) {
			if (++steps % BUILD_PAUSE_STRIDE === 0) yield;
			const entry = path[index];
			handleEntryResetTracking(entry);
			const head = heads?.get(index);
			if (head) pushMessage(head);
			else if (entry.type === "message") trackMessageCacheState(entry.message);
		}
		for (let index = from; index < path.length; index++) {
			if (++steps % BUILD_PAUSE_STRIDE === 0) yield;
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
							idle: entry.idle,
						},
					),
				);
			} else {
				appendMessage(entry);
			}
		}
	} else if (
		resetBoundaryIdx >= 0 &&
		resetBoundaryIdx >
			(compaction
				? (start?.compactionIdx ?? path.findIndex(e => e.type === "compaction" && e.id === compaction.id))
				: -1)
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
		const remoteReplacementHistory = remotePayload?.items;
		// Anthropic server compaction persists a plain-text summary plus its
		// native replay; the kept tail still comes from entries below.
		const anthropicPayload = getAnthropicCompactionPayload(compaction.preserveData);
		const providerPayload = remotePayload ?? anthropicPayload;

		// Find compaction index in path
		const compactionIdx =
			start?.compactionIdx ?? path.findIndex(e => e.type === "compaction" && e.id === compaction.id);

		// A natively replayed summary must not invalidate the retained tail's
		// bound thinking: the commit timestamp as historyRewriteAt would be newer
		// than the tail and strip its signatures on the next request. Predate the
		// marker before the first retained entry instead (other lanes use the
		// commit timestamp). The summary itself keeps the commit timestamp, which
		// still retires the tail's pre-compaction usage reports.
		// Remote replacement items take the place of raw kept turns for the
		// provider, but never for the display transcript.
		const replaced = remoteReplacementHistory !== undefined && !options?.transcript;
		const { firstKeptIdx, retainedStart } = start ?? compactionKeptRegion(path, compaction, compactionIdx, replaced);
		let historyRewriteAt: number | undefined;
		if (anthropicPayload !== undefined) {
			const firstRetained = path[retainedStart < compactionIdx ? retainedStart : compactionIdx + 1];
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
						firstKeptIdx ?? compactionIdx,
						savedBudget === undefined ? configuredBudget : Math.min(savedBudget, configuredBudget),
						options?.retainedPrompts,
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
				idle: compaction.idle,
				historyRewriteAt,
			},
		);
		// A live-ended notice paired with a kept prompt belongs to the tail,
		// not to the summarized prefix. Rebuild the converter state at the cut
		// so that the kept answer (including signed thinking) replays unchanged.
		if (!options?.transcript) {
			let change: boolean | undefined;
			const stop = Math.max(resetBoundaryIdx + 1, from);
			for (let i = retainedStart - 1; i >= stop && change === undefined; --i) change = liveVoiceChangeOf(path[i]!);
			// The entries before `from` answer from the slot, as the same walk over them left it.
			if (change === undefined && prefix && resetBoundaryIdx < from) change = prefix.liveVoiceOpen;
			if (change) compactionSummaryMsg.liveVoiceOpen = true;
		}
		// Agent context (non-transcript): summary first so the LLM sees the
		// compacted context before recent messages.
		if (!options?.transcript) {
			pushMessage(compactionSummaryMsg);
		}

		// A notebook does not summarize the discarded prefix of the current
		// request. Retain the initiating request and the newest interjections
		// that fit the retained-message budget by themselves, in journal order. A replacement
		// payload already carries that prefix; replaying it would send it twice.
		// An interjection that does not fit drops every older one with it, so a
		// cancellation is never omitted while an earlier permission remains.
		if (
			!options?.transcript &&
			!replaced &&
			isRecord(compaction.details) &&
			compaction.details.kind === "experimental-context-rollover"
		) {
			const interjections: SessionEntry[] = [];
			let request: SessionEntry | undefined;
			for (let i = compactionIdx - 1; i > resetBoundaryIdx; i--) {
				const entry = path[i];
				if (!isRolloverRequestEntry(entry)) continue;
				if (!isRolloverInterjection(entry)) {
					if (i < retainedStart) request = entry;
					break;
				}
				if (i < retainedStart) interjections.push(entry);
			}
			interjections.reverse();
			const budget = options?.retainedMessageTokenBudget ?? V2_RETAINED_MESSAGE_TOKEN_BUDGET;
			for (const entry of fitRolloverReplay(request, interjections, budget)) appendMessage(entry);
		}

		// The remote replacement payload (OpenAI remote compaction) carries the
		// kept turns for the LLM context only; it is not rendered as visible
		// messages. The collapsed display transcript must still emit the kept
		// SessionEntry rows so a remotely-compacted session keeps its recent
		// turns visible instead of showing only the summary and post-compaction.
		if (!remoteReplacementHistory || options?.transcript) {
			// Emit kept messages (before compaction, starting from firstKeptEntryId).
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
						if (opensBoundedTranscript(entry)) {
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
		} else {
			for (let i = retainedStart; i < compactionIdx; i++) appendMessage(path[i]);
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

	if (notes) {
		const renderedNotes = renderContextNotesRevision(notes);
		if (renderedNotes.length > 0) {
			// Ids are unique on a session's path: the entry the walk found is the first with its id.
			const sourceEntry = keep ? notesSource?.entry : path.find(entry => entry.id === notes.entryId);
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
		if (++steps % BUILD_PAUSE_STRIDE === 0) yield;
		if (message.role === "toolResult") pairedToolResultIds.add(message.toolCallId);
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		if (++steps % BUILD_PAUSE_STRIDE === 0) yield;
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
	// The live context held such a turn until something dropped it, though, so
	// the turn and its paired results ride on the message before them
	// (`left-out-turns.ts`).
	// Keep the interrupted-thinking continuity pair: convertToLlm strips the
	// unsafe trailing thinking from that assistant and sends the hidden
	// continuity note instead. Keep a failed turn the live context kept to
	// continue from: one marked so, or one its reminder follows.
	if (!options?.transcript) {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (isContinueReminder(message) && messages[pastTurnResults(messages, i - 1, -1)]?.role !== "assistant") {
				messages.splice(i, 1);
				continue;
			}
			const next = messages[i + 1];
			if (
				message.role !== "assistant" ||
				(message.stopReason !== "aborted" && message.stopReason !== "error") ||
				message.continued === true ||
				isContinueReminder(messages[pastTurnResults(messages, i + 1, 1)]) ||
				(next?.role === "custom" && next.customType === INTERRUPTED_THINKING_MESSAGE_TYPE)
			) {
				const turns = getLeftOutTurns(message);
				if (turns) {
					messages[i] = withLeftOutTurns(message, turnsHeldBefore(turns, messageAfterLeftOutTurns(messages, i)));
				}
				continue;
			}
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
				// A provider may use a call id again: the results of a later turn are not this one's.
				const nextTurn = messages.findIndex((later, index) => index >= i && later.role === "assistant");
				for (let j = (nextTurn < 0 ? messages.length : nextTurn) - 1; j >= i; j--) {
					const candidate = messages[j];
					if (candidate?.role === "toolResult" && droppedToolCallIds.has(candidate.toolCallId)) {
						messages.splice(j, 1);
						removed.splice(1, 0, candidate);
					}
				}
			}
			leaveOutAfter(i - 1, removed.flatMap(withTurnsLeftOutAfter));
		}
	}

	let transcriptMessages = messages;
	if (options?.transcript && options.diagnosticTranscript) {
		transcriptMessages = [];
		for (const message of messages) {
			if (++steps % BUILD_PAUSE_STRIDE === 0) yield;
			transcriptMessages.push(diagnosticTranscriptMessage(message));
		}
	}
	return {
		messages: transcriptMessages,
		cacheMissExplainedAt: options?.transcript ? cacheMissExplainedAt : undefined,
		nextCacheMissExplained: options?.transcript ? pendingReset : undefined,
		...(clipped && { clipped }),
		thinkingLevel,
		configuredThinkingLevel,
		hasSavedThinkingEntry,
		serviceTier,
		models,
		injectedTtsrRules,
		mode,
		modeData,
	};
}
