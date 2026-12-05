/**
 * The resume record a compaction entry carries ({@link ResumeRecord},
 * `CompactionEntry.resume`): what the entries before the compaction's cut give
 * a resume, so that a resume can read the session header and the entries from
 * the cut on alone. {@link buildResumeRecord} builds it as
 * `SessionManager.appendCompaction` writes the entry. Where a reader at open
 * derives its answer from a sum over the entries, the record holds that answer
 * (the usage totals as the session's entry index sums them,
 * {@link addEntryUsage}; the last use of each credential pin; the count of
 * compactions); where a reader reads entries, the record copies the entries it
 * reads, chosen as that reader chooses them: by the carry rules beside the
 * cold-kind table (`carryOf` in cold-entry-policy.ts), each taking what the
 * reader takes, and by the selections of {@link selectCarried} for the readers
 * that read several entries.
 */
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { Usage } from "@oh-my-pi/pi-ai";
import { isRecord, logger, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { isSettingsInitialized, Settings } from "../config/settings";
import { isEvalActivity } from "../eval/state";
import { stripMemoryTags } from "../hindsight/content";
import { fromCodes, markerPosition, pendingRecordOf, retainScopes } from "../hindsight/retain-entry";
import {
	cfgHindsightRecallContextTurns,
	cfgHindsightRecallMaxQueryChars,
	cfgHindsightRetainOverlapTurns,
} from "../hindsight/settings";
import { isUserTurn, messageEntryAt } from "../hindsight/transcript";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgMnemopiRecallContextTurns, cfgMnemopiRecallMaxQueryChars } from "../mnemopi/settings";
import { observedPromptCacheTtlMs } from "./cache-warmer";
import {
	type CarryContext,
	CarryRuleError,
	callCarryRule,
	carryKindOf,
	carryOf,
	carryRulesDigest,
	compactionRolloverRequest,
	DEFAULT_MODEL_INFERENCE_KIND,
	type DerivedCarry,
	type EntryCarry,
	HIDDEN_RECALL_KIND,
	MEMORY_CHANGES_KIND,
	MEMORY_RECALL_KIND,
	PROMPT_DIGEST_KIND,
	PROMPT_HOLD_KINDS,
	TODO_SNAPSHOT_KIND,
} from "./cold-entry-policy";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "./exit-diagnostics";
import {
	type CompactionEntry,
	RESUME_RECORD_VERSION,
	RESUME_STAND_IN_CUSTOM_TYPE,
	type ResumeCarriedEntry,
	type ResumeIdFilter,
	type ResumeIdSet,
	type ResumeMemoryReads,
	type ResumeRecord,
	type SessionEntry,
	type UsageStatistics,
} from "./session-entries";
import { movesConversation } from "./session-listing";
import { isUsageWindowBoundary } from "./session-stats";
import { promptDigestOfEntry, toolsDigestOfEntry } from "./session-tools";

/** Bytes of JSON text past which a record is left out of its compaction entry: 256 KiB. */
export const RESUME_RECORD_MAX_BYTES = 256 * 1024;

export function emptyUsageStatistics(): UsageStatistics {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		orchestrationInput: 0,
		orchestrationOutput: 0,
		orchestrationCacheRead: 0,
		premiumRequests: 0,
		cost: 0,
		subagentCost: 0,
	};
}

/** The child's usage a completed `task` result's details hold. */
export function taskUsageFrom(details: unknown): Usage | undefined {
	if (details === null || typeof details !== "object") return undefined;
	const maybeUsage = (details as Record<string, unknown>).usage;
	return maybeUsage !== null && typeof maybeUsage === "object" ? (maybeUsage as Usage) : undefined;
}

/** The usage `entry` counts toward the session's totals: a side call's, an assistant reply's, a `task` result's. */
export function entryUsage(entry: SessionEntry): Usage | undefined {
	if (entry.type === "model_usage") return entry.usage;
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (message.role === "assistant") return message.usage;
	if (message.role === "toolResult" && message.toolName === "task") return taskUsageFrom(message.details);
	return undefined;
}

function addUsage(target: UsageStatistics, usage: Usage | undefined): void {
	if (!usage) return;
	target.input += usage.input;
	target.output += usage.output;
	target.cacheRead += usage.cacheRead;
	target.cacheWrite += usage.cacheWrite;
	target.totalTokens += usage.totalTokens;
	target.orchestrationInput += usage.orchestration?.input ?? 0;
	target.orchestrationOutput += usage.orchestration?.output ?? 0;
	target.orchestrationCacheRead += usage.orchestration?.cacheRead ?? 0;
	target.premiumRequests += usage.premiumRequests ?? 0;
	target.cost += usage.cost.total;
}

/** Add `entry`'s usage to `totals`, as the session's entry index (`SessionEntryIndex`) sums it. */
export function addEntryUsage(totals: UsageStatistics, entry: SessionEntry): void {
	const usage = entryUsage(entry);
	addUsage(totals, usage);
	// Completed `task` results carry the child's spend; tracked apart so the
	// status line can split the session's own cost from its subagents'.
	if (usage && entry.type === "message" && entry.message.role === "toolResult") {
		totals.subagentCost += usage.cost.total;
	}
}

/** A setting's default, for the memory reads of settings nobody loaded. */
function defaultNumber(setting: { readonly definition: { readonly default?: unknown } }): number {
	return Number(setting.definition.default);
}

/** Hindsight's recall query holds earlier messages only from two user turns on (`composeRecallQuery`). */
function hindsightRecallTurns(turns: number): number {
	return turns <= 1 ? 0 : turns;
}

/**
 * What the memory backend's reads of older messages need ({@link ResumeMemoryReads}), by this thread's global
 * settings: Mnemopi's recall query, which reads at least the last user message; Hindsight's, which reads earlier
 * messages from two turns on, and its retain, which reads past its position. With settings nobody loaded (an
 * embedder, a test), what either backend reads by default; with memory off, nothing.
 */
export function resumeMemoryReads(): ResumeMemoryReads {
	if (!isSettingsInitialized()) {
		return {
			recallTurns: Math.max(
				defaultNumber(cfgMnemopiRecallContextTurns),
				hindsightRecallTurns(defaultNumber(cfgHindsightRecallContextTurns)),
			),
			recallChars: Math.max(
				defaultNumber(cfgMnemopiRecallMaxQueryChars),
				defaultNumber(cfgHindsightRecallMaxQueryChars),
			),
			retain: true,
			retainOverlapTurns: defaultNumber(cfgHindsightRetainOverlapTurns),
		};
	}
	const settings = Settings.instance;
	switch (cfgMemoryBackend.get(settings)) {
		case "hindsight":
			return {
				recallTurns: hindsightRecallTurns(cfgHindsightRecallContextTurns.get(settings)),
				recallChars: cfgHindsightRecallMaxQueryChars.get(settings),
				retain: true,
				retainOverlapTurns: cfgHindsightRetainOverlapTurns.get(settings),
			};
		case "mnemopi":
			return {
				recallTurns: Math.max(1, Math.floor(cfgMnemopiRecallContextTurns.get(settings))),
				recallChars: cfgMnemopiRecallMaxQueryChars.get(settings),
				retain: false,
				retainOverlapTurns: 0,
			};
		default:
			return { recallTurns: 0, recallChars: 0, retain: false, retainOverlapTurns: 0 };
	}
}

function sameMemoryReads(a: ResumeMemoryReads, b: ResumeMemoryReads): boolean {
	return (
		a.recallTurns === b.recallTurns &&
		a.recallChars === b.recallChars &&
		a.retain === b.retain &&
		a.retainOverlapTurns === b.retainOverlapTurns
	);
}

/** What {@link buildResumeRecord} reads. */
export interface ResumeRecordSource {
	/** The id of the session the record is for, as its header names it. */
	readonly sessionId: string;
	/** The session's entries in file order; the compaction is not among them yet. */
	readonly entries: readonly SessionEntry[];
	/** The branch the compaction is appended to: from the root to its parent. */
	readonly path: readonly SessionEntry[];
	/** The compaction entry being written. */
	readonly compaction: CompactionEntry;
	/** `entry` as its session line holds it: the copy a record keeps. */
	readonly copy: (entry: SessionEntry) => SessionEntry;
	/**
	 * The entry the session holds under `id`, if any: a previous record's copy of an entry the session holds is
	 * copied again from that entry, with the patches made to it since.
	 */
	readonly held?: (id: string) => SessionEntry | undefined;
	/** The compaction's time (Unix ms): an entry is carried only while it is in force then. */
	readonly now?: number;
	/** What the memory backend's reads need; by default {@link resumeMemoryReads}. */
	readonly memory?: ResumeMemoryReads;
}

/** Where a compaction's cut lies: the index on the path and in the file of the first entry its context keeps. */
interface Cut {
	readonly pathIndex: number;
	readonly fileIndex: number;
}

/** An entry a record may carry, at its place in file order among the candidates, and on the path or not. */
interface Candidate {
	order: number;
	readonly entry: SessionEntry;
	readonly onPath: boolean;
	readonly pathMessages: number | undefined;
	/** A previous record's copy of an entry the session does not hold, in its stored form already. */
	readonly stored: boolean;
	/**
	 * A previous record's copy an extension's rule made ({@link ResumeCarriedEntry.derived}): the key and expiry it
	 * stored for it.
	 */
	readonly derived: DerivedCarry | undefined;
	/** For an entry on the path: {@link CarryContext.pathTime}, as a previous record stored it for its copies. */
	readonly pathTime: number | undefined;
}

/**
 * The record of `source.compaction`: the carry rules and the readers'
 * selections applied to every entry before its cut, on every branch, in file
 * order, with the session's id, the rules and memory reads it was built under,
 * the entry count, the count of messages on the path, the path's newest
 * message time, the count of compactions, the usage totals, the last use of
 * each credential pin and the set of every id. Where the newest compaction on
 * the path with a record this build reads, of the same session and built
 * under the same rules and memory reads, cuts no later in the file, they are
 * applied to that record's copies and the entries between its cut and this
 * one, and its counts, totals and id set are carried on, so a session
 * compacted many times keeps a bounded record; otherwise to every entry before
 * the cut. A record whose JSON text passes {@link RESUME_RECORD_MAX_BYTES} is
 * written without its id set when that brings it within the cap (and one built
 * on such a record has none either), else not at all; either way a warning
 * names what overflowed. Any error while it is built leaves the record out,
 * with a warning naming its cause: the entry and kind of an entry `copy` could
 * not copy, or the extension rule whose function threw ({@link CarryRuleError}).
 */
export function buildResumeRecord(source: ResumeRecordSource): ResumeRecord | undefined {
	let uncopied: { entryId: string; kind: string } | undefined;
	const copy = (entry: SessionEntry): SessionEntry => {
		try {
			return source.copy(entry);
		} catch (error) {
			uncopied ??= { entryId: entry.id, kind: carryKindOf(entry) };
			throw error;
		}
	};
	try {
		return buildRecord({ ...source, copy });
	} catch (error) {
		const message = "Compaction written without its resume record";
		if (uncopied) {
			logger.warn(`${message}: entry ${uncopied.entryId} (${uncopied.kind}) before its cut could not be copied`, {
				...uncopied,
				error: String(error),
			});
		} else if (error instanceof CarryRuleError) {
			logger.warn(`${message}: the carry rule of "${error.rule}" threw in its \`${error.part}\``, {
				rule: error.rule,
				part: error.part,
				error: String(error.reason),
			});
		} else {
			logger.warn(`${message}: building it failed`, { error: String(error) });
		}
		return undefined;
	}
}

/** {@link buildResumeRecord}, throwing what goes wrong. */
function buildRecord(source: ResumeRecordSource): ResumeRecord | undefined {
	const { entries, path, copy, sessionId } = source;
	const now = source.now ?? Date.now();
	const memory = source.memory ?? resumeMemoryReads();
	const cut = cutOf(entries, path, source.compaction, path.length);
	if (cut === undefined) return undefined;
	const rules = carryRulesDigest();
	const base = previousRecord(entries, path, cut.fileIndex, { sessionId, rules, memory });
	// A previous record without an id set leaves the ids before its cut unknown: this one holds none either.
	const ids = base === undefined || base.record.ids !== undefined ? new IdSetWriter(base?.record.ids) : undefined;
	let entryCount = base?.record.entryCount ?? 0;
	let pathMessageCount = base?.record.pathMessageCount ?? 0;
	let pathTime = base?.record.pathTime;
	let compactionCount = base?.record.compactionCount ?? 0;
	let userTurns = base?.record.userTurns ?? 0;
	const usage = base ? { ...base.record.usage } : emptyUsageStatistics();
	const pins = new Map<string, number>(base ? Object.entries(base.record.pinLastUsedAt) : []);
	// The path's entries in the scope that the base does not cover: those from the base's cut to this one.
	const onPath = new Set<SessionEntry>();
	for (let index = base?.cut.pathIndex ?? 0; index < cut.pathIndex; index++) onPath.add(path[index]!);
	// The entries the compaction's context reads by position before its cut: the request an
	// `experimental-context-rollover` compaction takes from before its kept entries; the replay-through entry of a
	// compaction that keeps none, which a context build finds its kept start by; and the side calls its usage window
	// counts before its first kept entry (`forEachActiveModelUsage`), back to the entry that bounds the window, with
	// that entry, so the window of the copies and the entries from the cut on ends where the full path's does.
	const named: number[] = [];
	const requestIndex = compactionRolloverRequest(path, source.compaction, path.length);
	if (requestIndex !== -1) named.push(requestIndex);
	const through = source.compaction.providerReplayThroughEntryId;
	if (source.compaction.firstKeptEntryId === "" && through) {
		const throughIndex = path.findIndex(entry => entry.id === through);
		if (throughIndex !== -1 && throughIndex < cut.pathIndex) named.push(throughIndex);
	}
	if (source.compaction.firstKeptEntryId !== "") {
		for (let index = cut.pathIndex - 1; index >= 0; index--) {
			const entry = path[index]!;
			if (isUsageWindowBoundary(entry)) {
				named.push(index);
				break;
			}
			if (entry.type === "model_usage") named.push(index);
		}
	}

	// The candidates in file order: the previous record's copies, then every entry from its cut to this one.
	const candidates: Candidate[] = [];
	for (const carried of base?.record.carried ?? []) {
		const derived: DerivedCarry | undefined = carried.derived
			? { key: carried.key ?? "", keys: carried.keys, until: carried.until }
			: undefined;
		const held = derived ? undefined : source.held?.(carried.entry.id);
		candidates.push({
			order: candidates.length,
			entry: held ?? carried.entry,
			onPath: carried.onPath,
			pathMessages: carried.pathMessages,
			stored: held === undefined,
			derived,
			pathTime: carried.pathTime,
		});
	}
	let baseCandidates = candidates.length;
	for (let index = base?.cut.fileIndex ?? 0; index < cut.fileIndex; index++) {
		const entry = entries[index]!;
		entryCount++;
		addEntryUsage(usage, entry);
		ids?.add(entry.id);
		if (entry.type === "compaction") compactionCount++;
		if (isUserTurn(entry)) userTurns++;
		const entryOnPath = onPath.has(entry);
		if (entryOnPath) {
			if (entry.type === "message") pathMessageCount++;
			if (entry.type === "message" || entry.type === "custom_message") {
				const time = Date.parse(entry.timestamp);
				if (!Number.isNaN(time)) pathTime = Math.max(pathTime ?? time, time);
			}
			notePinUse(pins, entry);
		}
		candidates.push({
			order: candidates.length,
			entry,
			onPath: entryOnPath,
			pathMessages: entryOnPath ? pathMessageCount : undefined,
			stored: false,
			derived: undefined,
			pathTime: entryOnPath ? pathTime : undefined,
		});
	}
	// A named entry older than the base's cut that the base does not carry: placed among the base's copies by file order.
	for (const pathIndex of base ? named : []) {
		const entry = path[pathIndex]!;
		if (pathIndex >= base!.cut.pathIndex || candidates.some(item => item.entry.id === entry.id)) continue;
		const fileIndex = entries.indexOf(entry);
		let at = 0;
		while (at < baseCandidates && entries.findIndex(other => other.id === candidates[at]!.entry.id) < fileIndex) at++;
		let pathMessages = 0;
		let namedTime: number | undefined;
		for (let index = 0; index <= pathIndex; index++) {
			const before = path[index]!;
			if (before.type === "message") pathMessages++;
			if (before.type === "message" || before.type === "custom_message") {
				const time = Date.parse(before.timestamp);
				if (!Number.isNaN(time)) namedTime = Math.max(namedTime ?? time, time);
			}
		}
		candidates.splice(at, 0, {
			order: 0,
			entry,
			onPath: true,
			pathMessages,
			stored: false,
			derived: undefined,
			pathTime: namedTime,
		});
		candidates.forEach((item, index) => {
			item.order = index;
		});
		baseCandidates++;
	}

	const carried = selectCarried({
		candidates,
		context: { sessionId, now },
		named: new Set(named.map(pathIndex => path[pathIndex]!.id)),
		tail: entries.slice(cut.fileIndex),
		compaction: source.compaction,
		memory,
		copy,
	}).map(({ candidate, carry, entry, made, standIn }) => {
		const kept: ResumeCarriedEntry = {
			entry: withoutRecord(entry ?? (candidate.stored ? candidate.entry : copy(candidate.entry))),
			onPath: candidate.onPath,
		};
		if (candidate.onPath) {
			kept.pathMessages = candidate.pathMessages;
			if (carry.spec && !standIn && candidate.pathTime !== undefined) kept.pathTime = candidate.pathTime;
		}
		// A previous record's stand-in goes on as it is.
		if (made || standIn || candidate.derived) kept.derived = true;
		if (made) {
			if (carry.key !== "") kept.key = carry.key;
			if (carry.keys) kept.keys = [...carry.keys];
			// An expiry that never came (`-Infinity`: no time to read) is stored as the epoch, which has passed too.
			if (carry.until !== undefined && carry.until !== Infinity) kept.until = Math.max(carry.until, 0);
		}
		return kept;
	});
	const idSet = ids?.finish();
	const record: ResumeRecord = {
		version: RESUME_RECORD_VERSION,
		sessionId,
		rules,
		memory,
		entryCount,
		pathMessageCount,
		...(pathTime !== undefined && { pathTime }),
		compactionCount,
		userTurns,
		cutEntryId: cut.fileIndex < entries.length ? entries[cut.fileIndex]!.id : source.compaction.id,
		usage,
		pinLastUsedAt: Object.fromEntries(pins),
		...(idSet && { ids: idSet }),
		carried,
	};
	const bytes = jsonBytes(record);
	if (bytes <= RESUME_RECORD_MAX_BYTES) return record;
	const { ids: _ids, ...withoutIds } = record;
	const withoutIdsBytes = idSet ? jsonBytes(withoutIds) : bytes;
	if (idSet && withoutIdsBytes <= RESUME_RECORD_MAX_BYTES) {
		logger.warn("Compaction resume record written without its id set: the id set takes it past its size cap", {
			bytes,
			idSetBytes: jsonBytes(idSet),
			capBytes: RESUME_RECORD_MAX_BYTES,
		});
		return withoutIds;
	}
	logger.warn("Compaction written without its resume record: the record passes its size cap", {
		bytes,
		capBytes: RESUME_RECORD_MAX_BYTES,
		kinds: overflowedKinds(record, bytes),
	});
	return undefined;
}

function jsonBytes(value: unknown): number {
	return Buffer.byteLength(stringifyDeepJson(value) ?? "", "utf8");
}

/** A copy of an older compaction, the boundary of a usage window, holds no record of its own. */
function withoutRecord(entry: SessionEntry): SessionEntry {
	if (entry.type !== "compaction" || !("resume" in entry)) return entry;
	const { resume: _resume, ...rest } = entry;
	return rest as SessionEntry;
}

/** What {@link selectCarried} reads. */
interface Scope {
	readonly candidates: readonly Candidate[];
	readonly context: { readonly sessionId: string; readonly now: number };
	/** The ids of the entries the compaction's context reads by name before its cut. */
	readonly named: ReadonlySet<string>;
	/** The entries from the cut to the compaction, in file order: read at open with the record. */
	readonly tail: readonly SessionEntry[];
	readonly compaction: CompactionEntry;
	readonly memory: ResumeMemoryReads;
	readonly copy: (entry: SessionEntry) => SessionEntry;
}

/**
 * A candidate the record carries, with its carry ({@link carryOf}): its copy, the copy an extension's rule made of it
 * (`made`), or a stand-in (`standIn`, {@link standInOf}).
 */
interface Selected {
	readonly candidate: Candidate;
	readonly carry: EntryCarry;
	readonly entry?: SessionEntry;
	readonly made?: boolean;
	readonly standIn?: boolean;
}

/**
 * The candidates' selection as it is made: the candidates kept for their readers, those carried only for their place
 * on the path (`positional`: read by id or by time, not by kind), the copies extensions' rules made, and for each
 * entry an extension's fold folded into another candidate's copy, that candidate.
 */
interface Selection {
	readonly kept: Set<Candidate>;
	readonly positional: Set<Candidate>;
	readonly made: Map<Candidate, SessionEntry>;
	readonly foldedInto: Map<Candidate, Candidate>;
}

/**
 * The candidates the record carries, in file order: those the carry table keeps ({@link carryOf},
 * {@link keepByRules}), those the readers that read several entries take, each selected as its reader reads them
 * ({@link keepFallbackWalk}, {@link keepRecalls}, {@link keepConversation}, {@link keepPromptCacheObservation},
 * {@link keepHindsight}, {@link keepRecallQuery}), and those carried for their place on the path: the entries the
 * compaction names by position (`Scope.named`) and the entries that hold the path's newest time
 * ({@link keepTimeHolders}). An entry carried only for its place whose value an extension's fold already holds in
 * another copy is carried as a stand-in, so that no reader of its kind reads its value twice. Each selection keeps,
 * of the entries before a previous record's cut, only entries that record keeps, so a record built on the previous
 * record is the record built from every entry.
 */
function selectCarried(scope: Scope): Selected[] {
	const { candidates } = scope;
	const carries = candidates.map(candidate =>
		carryOf(candidate.entry, contextOf(scope, candidate), candidate.derived),
	);
	const selection: Selection = { kept: new Set(), positional: new Set(), made: new Map(), foldedInto: new Map() };
	const path = candidates.filter(candidate => candidate.onPath);
	keepByRules(scope, carries, selection);
	const { kept, positional, made, foldedInto } = selection;
	keepFallbackWalk(candidates, path, kept);
	keepRecalls(path, carries, kept);
	keepConversation(candidates, path, kept);
	keepPromptCacheObservation(path, kept);
	keepHindsight(scope, kept);
	keepRecallQuery(scope, kept);
	keepTimeHolders(path, kept, positional);
	return [...new Set([...kept, ...positional])]
		.sort((a, b) => a.order - b.order)
		.map((candidate): Selected => {
			const carry = carries[candidate.order]!;
			const copy = made.get(candidate);
			if (copy) return { candidate, carry, entry: copy, made: true };
			if (!kept.has(candidate) && foldedInto.has(candidate)) {
				return { candidate, carry, entry: standInOf(candidate.entry), standIn: true };
			}
			return { candidate, carry };
		});
}

function inForce(carry: EntryCarry, now: number): boolean {
	return carry.until === undefined || carry.until > now;
}

/** `made`, an extension's copy of `entry`, with `entry`'s type, id, parent, time and custom type. */
function framed(entry: SessionEntry, made: SessionEntry): SessionEntry {
	return {
		...made,
		type: entry.type,
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		...("customType" in entry && { customType: entry.customType }),
	} as SessionEntry;
}

/**
 * A stand-in for `entry` ({@link RESUME_STAND_IN_CUSTOM_TYPE}): its id, parent and time, as a `custom` entry for a
 * `custom` entry and a hidden `custom_message` for any other, which no reader reads as `entry`'s kind. A context build
 * finds a compaction's kept start by its id; a reader of the path's newest time reads its time; a usage window ends
 * at it where it ends at `entry`.
 */
function standInOf(entry: SessionEntry): SessionEntry {
	const frame = { id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp };
	return entry.type === "custom"
		? { type: "custom", customType: RESUME_STAND_IN_CUSTOM_TYPE, ...frame }
		: { type: "custom_message", customType: RESUME_STAND_IN_CUSTOM_TYPE, content: "", display: false, ...frame };
}

/**
 * The entries the carry table keeps: every one in force for an `all` rule; for a newest rule, the newest of each of
 * its keys that its readers take, while that newest is in force (one that a newer entry of its key ended is not
 * carried); a `*-on-path` rule only on the path. Then the readers' own choices among them: the default model's
 * assistant reply only where no default model change is carried, the HUD choice of the carried to-do snapshot, the
 * newest two prompt digests of distinct digests and the hold records from the second of them on, and the memory
 * change reports that no recall of their scope or `/clear` follows. Last, an extension's `fold`, `limit` and
 * `project` ({@link CarryRuleSpec}): a fold's copy is kept whether or not its newest entry is in force, as a later
 * entry of its key folds onto every earlier one; a `limit` with an expiry keeps an entry while fewer than `limit`
 * newer kept ones stay in force as long as it does (with a newest rule, every newest in force, since a newer entry
 * of another key may end sooner than the one it replaces). The entries the compaction names by position are carried
 * for their place (`Selection.positional`).
 */
function keepByRules(scope: Scope, carries: readonly EntryCarry[], selection: Selection): void {
	const { candidates, named, context } = scope;
	const { kept, positional, made, foldedInto } = selection;
	const newest = new Map<string, Candidate>();
	const folds = new Map<string, Candidate[]>();
	candidates.forEach((candidate, index) => {
		const carry = carries[index]!;
		if (named.has(candidate.entry.id)) positional.add(candidate);
		if (carry.rule === "none") return;
		if (!candidate.onPath && (carry.rule === "newest-on-path" || carry.rule === "all-on-path")) return;
		if (carry.rule === "all" || carry.rule === "all-on-path") {
			if (inForce(carry, context.now)) kept.add(candidate);
			return;
		}
		if (carry.spec?.fold) {
			// A fold keeps one entry for an entry's first key.
			const key = `${carry.kind}\0${carry.key}`;
			newest.set(key, candidate);
			const folded = folds.get(key);
			if (folded) folded.push(candidate);
			else folds.set(key, [candidate]);
			return;
		}
		for (const key of carry.keys ?? [carry.key]) newest.set(`${carry.kind}\0${key}`, candidate);
	});
	for (const [key, candidate] of newest) {
		if (!folds.has(key) && !inForce(carries[candidate.order]!, context.now)) newest.delete(key);
	}

	// An assistant reply names the default model only on a path with no explicit default model change.
	if (newest.has(`model_change\0default`)) newest.delete(`${DEFAULT_MODEL_INFERENCE_KIND}\0`);
	// The HUD choice of the carried snapshot; a choice for an older snapshot no reader takes.
	const todo = newest.get(`${TODO_SNAPSHOT_KIND}\0`)?.entry.id;
	// The newest two prompt digest records of distinct digests.
	const digests = [...newest]
		.filter(([, candidate]) => carries[candidate.order]!.kind === PROMPT_DIGEST_KIND)
		.sort((a, b) => b[1].order - a[1].order);
	const holdsFrom = digests.length >= 2 ? digests[1]![1].order : -1;
	for (const [key, candidate] of newest) {
		const carry = carries[candidate.order]!;
		if (carry.kind === "custom:todo_hud_state" && key.split("\0")[1] !== todo) continue;
		if (carry.kind === PROMPT_DIGEST_KIND && digests.findIndex(([digest]) => digest === key) >= 2) continue;
		const folded = folds.get(key);
		if (!folded) {
			kept.add(candidate);
			continue;
		}
		const result = foldEntries(scope, folded, carries);
		if (result) {
			kept.add(candidate);
			made.set(candidate, framed(candidate.entry, result));
			for (const member of folded) if (member !== candidate) foldedInto.set(member, candidate);
		}
	}
	for (const candidate of kept) {
		if (PROMPT_HOLD_KINDS.has(carries[candidate.order]!.kind) && candidate.order < holdsFrom) kept.delete(candidate);
	}

	// Memory change reports read from the newest recall of their scope, or `/clear`, on.
	const recalled = new Set<unknown>();
	for (let index = candidates.length - 1; index >= 0; index--) {
		const candidate = candidates[index]!;
		if (!candidate.onPath) continue;
		const { entry } = candidate;
		const carry = carries[index]!;
		if (entry.type === "reset_boundary") break;
		if (carry.kind === MEMORY_RECALL_KIND && carry.rule !== "none") recalled.add(recalledScope(entry));
		else if (carry.kind === MEMORY_CHANGES_KIND && kept.has(candidate)) {
			const scope = entry.type === "custom_message" && isRecord(entry.details) ? entry.details.scope : undefined;
			if (recalled.has(scope)) kept.delete(candidate);
		}
	}
	for (let index = candidates.length - 1, cleared = false; index >= 0; index--) {
		const candidate = candidates[index]!;
		if (!candidate.onPath) continue;
		if (candidate.entry.type === "reset_boundary") cleared = true;
		else if (cleared && carries[index]!.kind === MEMORY_CHANGES_KIND) kept.delete(candidate);
	}

	// An extension's `limit`: of its kind, the newest entries kept.
	const limited = new Map<string, Candidate[]>();
	for (const candidate of kept) {
		const carry = carries[candidate.order]!;
		if (carry.spec?.limit === undefined) continue;
		const list = limited.get(carry.kind);
		if (list) list.push(candidate);
		else limited.set(carry.kind, [candidate]);
	}
	for (const list of limited.values()) {
		for (const candidate of overLimit(list, carries)) {
			kept.delete(candidate);
			made.delete(candidate);
		}
	}
	// An extension's `project`: the copy holds what its readers read.
	for (const candidate of kept) {
		const carry = carries[candidate.order]!;
		const project = carry.spec?.project;
		if (!project || made.has(candidate)) continue;
		const projected = callCarryRule(carry.name!, "project", () => project(copyOf(scope, candidate)));
		made.set(candidate, framed(candidate.entry, projected));
	}
}

/**
 * The kept candidates of one kind, `list`, that its rule's `limit` leaves out: past the newest `limit`; with an expiry
 * (`untilField`, `maxAgeMs`), an entry `limit` newer kept ones outlive (they stay in force at least as long), and
 * with a newest rule and an expiry, none.
 */
function overLimit(list: readonly Candidate[], carries: readonly EntryCarry[]): Candidate[] {
	const { limit, rule, untilField, maxAgeMs } = carries[list[0]!.order]!.spec!;
	const newestFirst = [...list].sort((a, b) => b.order - a.order);
	if (untilField === undefined && maxAgeMs === undefined) return newestFirst.slice(limit);
	if (rule === "newest" || rule === "newest-on-path") return [];
	const until = (candidate: Candidate) => carries[candidate.order]!.until ?? Infinity;
	return newestFirst.filter((candidate, index) => {
		let outliving = 0;
		for (let newer = 0; newer < index && outliving < limit!; newer++) {
			if (until(newestFirst[newer]!) >= until(candidate)) outliving++;
		}
		return outliving >= limit!;
	});
}

/** The scope a valid memory recall record read. */
function recalledScope(entry: SessionEntry): unknown {
	return entry.type === "custom" && isRecord(entry.data) ? entry.data.scope : undefined;
}

/** `candidate`'s entry as its session line holds it. */
function copyOf(scope: Scope, candidate: Candidate): SessionEntry {
	return candidate.stored ? candidate.entry : scope.copy(candidate.entry);
}

/** What a carry rule's functions know of `candidate` ({@link CarryContext}). */
function contextOf(scope: Scope, candidate: Candidate): CarryContext {
	return { ...scope.context, onPath: candidate.onPath, pathTime: candidate.pathTime };
}

/**
 * An extension's `fold` of the entries of one key, `folded` in file order: from a previous record's folded copy as
 * it is, then each later entry's copy; undefined where the fold keeps nothing.
 */
function foldEntries(
	scope: Scope,
	folded: readonly Candidate[],
	carries: readonly EntryCarry[],
): SessionEntry | undefined {
	const { spec, name } = carries[folded[0]!.order]!;
	const fold = spec!.fold!;
	let result: SessionEntry | undefined;
	for (const candidate of folded) {
		if (candidate.derived && result === undefined) {
			result = candidate.entry;
			continue;
		}
		const context = contextOf(scope, candidate);
		const entry = copyOf(scope, candidate);
		const kept = result;
		result = callCarryRule(name!, "fold", () => fold(kept, entry, context));
	}
	return result;
}

/**
 * The entries that hold the path's newest time (the greatest `timestamp` of a `message` or `custom_message` on the
 * path, the newest such entry of equal times) at each `message` and `custom_message` the record carries on the path,
 * and at the cut: a reader of that running time (an extension dating a card by the newest message before it) reads
 * on the record's copies what it reads on the whole path, where a clock that went back left an older entry holding
 * it. With a clock that only goes forward, an entry holds the time at itself, and none is added.
 */
function keepTimeHolders(path: readonly Candidate[], kept: ReadonlySet<Candidate>, positional: Set<Candidate>): void {
	let newestTime = Number.NEGATIVE_INFINITY;
	let holder: Candidate | undefined;
	const holders = new Set<Candidate>();
	for (const candidate of path) {
		const { entry } = candidate;
		if (entry.type !== "message" && entry.type !== "custom_message") continue;
		const time = Date.parse(entry.timestamp);
		if (!Number.isNaN(time) && time >= newestTime) {
			newestTime = time;
			holder = candidate;
		}
		if (holder && (kept.has(candidate) || positional.has(candidate))) holders.add(holder);
	}
	if (holder) holders.add(holder);
	for (const candidate of holders) positional.add(candidate);
}

/** Whether `entry`, a model change, is a live retry fallback (`role: "fallback"` to a fallback model). */
function isLiveFallback(entry: SessionEntry): boolean {
	return entry.type === "model_change" && entry.role === "fallback" && entry.resolvedModelIsFallback === true;
}

/**
 * The model changes on the path a fallback restore walks back from the newest: the newest, the run of live fallbacks
 * right before it and the change before that run, with the thinking level change before each (a walk from a later
 * change that goes on into these goes through the same run).
 */
function keepFallbackWalk(candidates: readonly Candidate[], path: readonly Candidate[], kept: Set<Candidate>): void {
	const modelChanges = path.filter(candidate => candidate.entry.type === "model_change");
	let fallbackRun = 0;
	while (fallbackRun < modelChanges.length - 1 && isLiveFallback(modelChanges.at(-2 - fallbackRun)!.entry)) {
		fallbackRun++;
	}
	for (const change of modelChanges.slice(-(fallbackRun + 2))) {
		kept.add(change);
		for (let index = change.order - 1; index >= 0; index--) {
			const before = candidates[index]!;
			if (!before.onPath || before.entry.type !== "thinking_level_change") continue;
			kept.add(before);
			break;
		}
	}
}

/**
 * The recalls `recall-entry.ts` reads past the carry table's newest of each scope and text, since `/clear`: the
 * newest recall of each scope that a message on the path follows (`findPersistedRecall`, `findConversationRecall`;
 * the newest message on the path is carried with it, {@link keepConversation}), and the newest hidden recall message
 * of each scope its recall names, with that recall (`findDeliveredRecall`, `findConversationRecall`).
 */
function keepRecalls(path: readonly Candidate[], carries: readonly EntryCarry[], kept: Set<Candidate>): void {
	const isRecall = (candidate: Candidate) => {
		const carry = carries[candidate.order]!;
		return carry.kind === MEMORY_RECALL_KIND && carry.rule !== "none";
	};
	let messageAfter = false;
	const followed = new Set<unknown>();
	for (let index = path.length - 1; index >= 0; index--) {
		const candidate = path[index]!;
		const { entry } = candidate;
		if (entry.type === "reset_boundary") break;
		if (entry.type === "message") messageAfter = true;
		else if (messageAfter && isRecall(candidate) && !followed.has(recalledScope(entry))) {
			followed.add(recalledScope(entry));
			kept.add(candidate);
		}
	}

	let recallsByText = new Map<string, Candidate>();
	let hidden = new Map<string, { message: Candidate; recall: Candidate | undefined }>();
	for (const candidate of path) {
		const { entry } = candidate;
		if (entry.type === "reset_boundary") {
			recallsByText = new Map();
			hidden = new Map();
		} else if (isRecall(candidate) && entry.type === "custom") {
			recallsByText.set(String(isRecord(entry.data) ? entry.data.text : ""), candidate);
		} else if (carries[candidate.order]!.kind === HIDDEN_RECALL_KIND && entry.type === "custom_message") {
			if (typeof entry.content !== "string") continue;
			const recall = recallsByText.get(entry.content);
			hidden.set(recall ? `scope\0${String(recalledScope(recall.entry))}` : "none", { message: candidate, recall });
		}
	}
	for (const { message, recall } of hidden.values()) {
		kept.add(message);
		if (recall) kept.add(recall);
	}
}

/** The newest of `candidates` whose entry passes `test`. */
function newestOf(candidates: readonly Candidate[], test: (entry: SessionEntry) => boolean): Candidate | undefined {
	for (let index = candidates.length - 1; index >= 0; index--) {
		if (test(candidates[index]!.entry)) return candidates[index];
	}
	return undefined;
}

function isAssistantMessage(entry: SessionEntry): boolean {
	return entry.type === "message" && entry.message.role === "assistant";
}

/**
 * The newest entries of the conversation that readers at open read:
 * - on the path, the newest message (`conversationTail`, which the interrupted-turn recovery, `hasRestorableTurn`
 *   and `sessionExitFollowsLastMessage` read, and the turn after a recall), and every message and tool start marker
 *   from the newest assistant reply on, that reply included (`createInterruptedToolResults` and
 *   `collectPendingToolCalls`, which pair that reply's tool calls with the results and start markers after it, and
 *   the abort record's model);
 * - the newest assistant reply anywhere (`#recordSessionExit`) and the newest user or assistant message
 *   (`hasConversationalHistory`);
 * - the newest conversation entry on the path and anywhere (`getConversationTip`);
 * - the newest mode change anywhere (`shouldEnterPlanModeOnStartup`) and the newest eval activity on the path
 *   (`historyHasEval`).
 */
function keepConversation(candidates: readonly Candidate[], path: readonly Candidate[], kept: Set<Candidate>): void {
	const keep = (candidate: Candidate | undefined) => {
		if (candidate) kept.add(candidate);
	};
	keep(newestOf(path, entry => entry.type === "message"));
	const reply = newestOf(path, isAssistantMessage);
	for (let index = reply ? path.indexOf(reply) : path.length; index < path.length; index++) {
		const { entry } = path[index]!;
		if (
			entry.type === "message" ||
			(entry.type === "custom" && entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE)
		) {
			kept.add(path[index]!);
		}
	}
	keep(newestOf(candidates, isAssistantMessage));
	keep(
		newestOf(
			candidates,
			entry => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"),
		),
	);
	keep(newestOf(path, movesConversation));
	keep(newestOf(candidates, movesConversation));
	keep(newestOf(candidates, entry => entry.type === "mode_change"));
	keep(newestOf(path, entry => entry.type === "message" && isEvalActivity(entry.message)));
}

/**
 * What the prompt cache observation reads on the path (`scanBranchPromptCache`): since `/clear`, the newest reply
 * that read or wrote the cache, the prompt and tool definitions digests recorded before it, the newest reply up to
 * it that named the cache's lifetime, and the newest warm refresh after it.
 */
function keepPromptCacheObservation(path: readonly Candidate[], kept: Set<Candidate>): void {
	let digest: Candidate | undefined;
	let toolsDigest: Candidate | undefined;
	let named: Candidate | undefined;
	let observed: Candidate[] | undefined;
	let refresh: Candidate | undefined;
	for (const candidate of path) {
		const { entry } = candidate;
		if (promptDigestOfEntry(entry) !== null) digest = candidate;
		else if (toolsDigestOfEntry(entry) !== null) toolsDigest = candidate;
		else if (entry.type === "reset_boundary") {
			observed = undefined;
			named = undefined;
			refresh = undefined;
		} else if (entry.type === "model_usage" && entry.cacheRefresh !== undefined) {
			if (observed) refresh = candidate;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const reply = entry.message;
			if (reply.stopReason === "error" || reply.usage.cacheRead + reply.usage.cacheWrite <= 0) continue;
			if (observedPromptCacheTtlMs(reply.usage) !== undefined) named = candidate;
			observed = [
				candidate,
				...(digest ? [digest] : []),
				...(toolsDigest ? [toolsDigest] : []),
				...(named ? [named] : []),
			];
			refresh = undefined;
		}
	}
	for (const candidate of observed ?? []) kept.add(candidate);
	if (refresh) kept.add(refresh);
}

/**
 * What Hindsight's retain readers read before the cut, for each scope a marker or pending record names
 * (`retain-entry.ts`, `append-entry.ts`), as they read the record's copies and the entries from the cut on:
 * - the position: the newest marker whose entry is held, of the copies and the entries from the cut to the
 *   compaction, and that entry;
 * - with retain, every message after the position (the next window: the last-turn mode's text messages and the
 *   append mode's assistant tool calls and the tool results that name their files, `extractAppendRecords`; and the
 *   entries a later marker can name), and the messages of the overlap's user turns before it, with every marker after
 *   the first of them (refused windows); after a start marker, every message;
 * - the newest pending record whose window's last entry is held and that no marker follows, the newest such record,
 *   and the entries each names.
 */
function keepHindsight(scope: Scope, kept: Set<Candidate>): void {
	const { candidates, tail, memory } = scope;
	const entries = [...candidates.map(candidate => candidate.entry), ...tail];
	const scopes = retainScopes(entries);
	if (scopes.size === 0) return;
	const held = new Set(entries.map(entry => entry.id));
	const byId = new Map(candidates.map(candidate => [candidate.entry.id, candidate]));
	const keepNamed = (id: string) => {
		const named = byId.get(id);
		if (named) kept.add(named);
	};
	for (const retained of scopes.keys()) {
		// The position, read back from the newest entry.
		let start = false;
		let position: string | undefined;
		for (let index = entries.length - 1; index >= 0 && !start && position === undefined; index--) {
			const named = markerPosition(entries[index]!, retained);
			if (named === undefined) continue;
			if (named === "") start = true;
			else if (held.has(named)) position = named;
			else continue;
			if (index < candidates.length) kept.add(candidates[index]!);
		}
		if (position !== undefined) keepNamed(position);
		if (memory.retain) {
			const at = position === undefined ? undefined : byId.get(position)?.order;
			const from = start ? -1 : at;
			if (from !== undefined || (position !== undefined && !byId.has(position))) {
				for (let index = (from ?? candidates.length - 1) + 1; index < candidates.length; index++) {
					if (candidates[index]!.entry.type === "message") kept.add(candidates[index]!);
				}
				let users = 0;
				let first = from === undefined ? candidates.length : from + 1;
				for (let index = from ?? candidates.length - 1; index >= 0 && users < memory.retainOverlapTurns; index--) {
					const message = messageEntryAt([candidates[index]!.entry], 0)?.message;
					if (!message) continue;
					kept.add(candidates[index]!);
					first = index;
					if (message.role === "user") users++;
				}
				for (let index = first; index < candidates.length; index++) {
					if (markerPosition(candidates[index]!.entry, retained) !== undefined) kept.add(candidates[index]!);
				}
			}
		}
		// The pending records, read back from the newest entry.
		let unfinished = false;
		let newestPending = false;
		for (let index = entries.length - 1; index >= 0 && !(unfinished && newestPending); index--) {
			const entry = entries[index]!;
			if (markerPosition(entry, retained) !== undefined) unfinished = true;
			const record = pendingRecordOf(entry, retained);
			if (!record || !held.has(fromCodes(record.data.lastEntryCodes))) continue;
			if (index < candidates.length) kept.add(candidates[index]!);
			keepNamed(fromCodes(record.data.lastEntryCodes));
			if (record.kind === "retain") keepNamed(fromCodes(record.data.firstEntryCodes));
			unfinished = true;
			newestPending = true;
		}
	}
}

/**
 * The messages the memory backend's recall query reads, of every branch in file order (`extractMessages`): back
 * from the newest, the messages of the query's last user turns, as far as its character budget reaches
 * (`composeRecallQuery`, `truncateRecallQuery`). The budget counts no more than the query's own lines do, without
 * the newest user message (the query's latest prompt), so the copies reach at least as far back as the query.
 */
function keepRecallQuery(scope: Scope, kept: Set<Candidate>): void {
	const { recallTurns, recallChars } = scope.memory;
	if (recallTurns <= 0) return;
	const { candidates } = scope;
	let users = 0;
	let chars = 0;
	for (let index = candidates.length - 1; index >= 0; index--) {
		const message = messageEntryAt([candidates[index]!.entry], 0)?.message;
		if (!message) continue;
		kept.add(candidates[index]!);
		if (message.role === "user") users++;
		if (users >= recallTurns) return;
		if (message.role !== "user" || users > 1)
			chars += `${message.role}: ${stripMemoryTags(message.content).trim()}`.length;
		if (users > 0 && chars > recallChars) return;
	}
}

/**
 * The record `compaction` holds when this build can read it, of session `sessionId` where given, built under the
 * carry rules extensions declare now and for the memory reads the settings give now (by default; `expected` gives
 * others): one of {@link RESUME_RECORD_VERSION}, of the shape it writes. Undefined for an entry an older build wrote,
 * a record of another version, session, rules or memory reads, and one that does not hold that shape: a count that
 * is not a whole number of zero or more, an id set whose filters do not hold the bits their capacities give or do
 * not count every entry (an empty set for entries among them), a copy that is no entry, a key, keys, expiry or path
 * time of a copy that is not of their type. A record may hold no id set
 * (one past its cap): the older entries are then loaded before an id is minted.
 */
export function readResumeRecord(
	compaction: CompactionEntry,
	sessionId?: string,
	expected?: { readonly rules?: string; readonly memory?: ResumeMemoryReads },
): ResumeRecord | undefined {
	const record: unknown = compaction.resume;
	if (!isRecord(record) || record.version !== RESUME_RECORD_VERSION) return undefined;
	if (typeof record.sessionId !== "string" || (sessionId !== undefined && record.sessionId !== sessionId)) {
		return undefined;
	}
	if (record.rules !== (expected?.rules ?? carryRulesDigest())) return undefined;
	const memory = record.memory;
	if (!isMemoryReads(memory) || !sameMemoryReads(memory, expected?.memory ?? resumeMemoryReads())) return undefined;
	const { entryCount, pathMessageCount, pathTime, compactionCount, userTurns, cutEntryId } = record;
	const { usage, pinLastUsedAt, ids, carried } = record;
	if (!isCount(entryCount) || !isCount(pathMessageCount) || pathMessageCount > entryCount) return undefined;
	if (!isCount(compactionCount) || compactionCount > entryCount) return undefined;
	if (!isCount(userTurns) || userTurns > entryCount) return undefined;
	if (typeof cutEntryId !== "string" || cutEntryId === "") return undefined;
	if (pathTime !== undefined && !Number.isFinite(pathTime)) return undefined;
	if (!isRecord(usage) || !Object.keys(emptyUsageStatistics()).every(key => Number.isFinite(usage[key]))) {
		return undefined;
	}
	if (!isRecord(pinLastUsedAt) || !Object.values(pinLastUsedAt).every(Number.isFinite)) return undefined;
	if (ids !== undefined && !isIdSetOf(ids, entryCount)) return undefined;
	if (!Array.isArray(carried)) return undefined;
	for (const item of carried) {
		if (!isRecord(item) || !isRecord(item.entry) || typeof item.onPath !== "boolean") return undefined;
		if (typeof item.entry.id !== "string" || typeof item.entry.type !== "string") return undefined;
		if (item.derived !== undefined && item.derived !== true) return undefined;
		if (item.key !== undefined && typeof item.key !== "string") return undefined;
		if (item.keys !== undefined && !(Array.isArray(item.keys) && item.keys.every(key => typeof key === "string"))) {
			return undefined;
		}
		if (item.until !== undefined && !Number.isFinite(item.until)) return undefined;
		if (item.pathTime !== undefined && !Number.isFinite(item.pathTime)) return undefined;
		const { pathMessages } = item;
		if (item.onPath ? !isCount(pathMessages) || pathMessages > pathMessageCount : pathMessages !== undefined) {
			return undefined;
		}
	}
	return record as unknown as ResumeRecord;
}

function isMemoryReads(value: unknown): value is ResumeMemoryReads {
	return (
		isRecord(value) &&
		isCount(value.recallTurns) &&
		isCount(value.recallChars) &&
		typeof value.retain === "boolean" &&
		isCount(value.retainOverlapTurns)
	);
}

function isCount(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Bits a record's id filters give each id they hold: a full filter reads about 0.8% of other ids as held. */
const ID_FILTER_BITS_PER_ID = 10;
/** Bit positions each id sets in a filter. */
const ID_FILTER_HASHES = 7;
/** Ids the first filter holds; each later filter holds twice as many as the one before. */
const ID_FILTER_FIRST_CAPACITY = 1024;

/** Whether `value` is an id set ({@link ResumeIdSet}) whose filters hold their bits and count `entryCount` ids. */
function isIdSetOf(value: unknown, entryCount: number): value is ResumeIdSet {
	if (!isRecord(value) || !Array.isArray(value.filters)) return false;
	const { hashes, bitsPerId, filters } = value;
	if (!Number.isSafeInteger(hashes) || (hashes as number) < 1 || (hashes as number) > 32) return false;
	if (!Number.isSafeInteger(bitsPerId) || (bitsPerId as number) < 1) return false;
	let counted = 0;
	for (const filter of filters) {
		if (!isRecord(filter) || !Number.isSafeInteger(filter.capacity) || typeof filter.bits !== "string") return false;
		const capacity = filter.capacity as number;
		const bits = capacity * (bitsPerId as number);
		if (capacity < 1 || bits % 8 !== 0 || !isCount(filter.count) || filter.count > capacity) return false;
		if (Buffer.from(filter.bits, "base64").length !== bits / 8) return false;
		counted += filter.count;
	}
	return counted === entryCount;
}

/*
 * The bit positions an id sets in a filter of `m` bits are `(h1 + j * h2) mod m`
 * for `j` from 0 to `hashes - 1`, `h1` and `h2` being the 32-bit MurmurHash3 of
 * the id's UTF-8 bytes with seeds 0 and 1; bit `b` is bit `b & 7` (the lowest
 * first) of byte `b >> 3`.
 */

/**
 * Adds ids to a copy of a record's id set ({@link ResumeIdSet}): the set's
 * full filters stay as they are, and its last filter takes ids until it holds
 * its capacity, when a filter twice its size starts.
 */
class IdSetWriter {
	readonly #filters: ResumeIdFilter[];
	#bits: Uint8Array | undefined;
	#capacity = 0;
	#count = 0;

	constructor(from?: ResumeIdSet) {
		this.#filters = from ? [...from.filters] : [];
		const last = this.#filters.at(-1);
		if (last && last.count < last.capacity) {
			this.#filters.pop();
			this.#bits = new Uint8Array(Buffer.from(last.bits, "base64"));
			this.#capacity = last.capacity;
			this.#count = last.count;
		}
	}

	add(id: string): void {
		if (!this.#bits || this.#count === this.#capacity) {
			this.#close();
			const last = this.#filters.at(-1);
			this.#capacity = last ? last.capacity * 2 : ID_FILTER_FIRST_CAPACITY;
			this.#bits = new Uint8Array((this.#capacity * ID_FILTER_BITS_PER_ID) / 8);
			this.#count = 0;
		}
		const bits = this.#bits;
		const bitCount = bits.length * 8;
		const h1 = Bun.hash.murmur32v3(id, 0);
		const h2 = Bun.hash.murmur32v3(id, 1);
		for (let j = 0; j < ID_FILTER_HASHES; j++) {
			const bit = (h1 + j * h2) % bitCount;
			bits[bit >> 3] = bits[bit >> 3]! | (1 << (bit & 7));
		}
		this.#count++;
	}

	/** The set: the full filters, then the one ids were last added to. */
	finish(): ResumeIdSet {
		this.#close();
		return { hashes: ID_FILTER_HASHES, bitsPerId: ID_FILTER_BITS_PER_ID, filters: [...this.#filters] };
	}

	/** Stores the filter ids were added to, and starts none. */
	#close(): void {
		if (!this.#bits) return;
		const bits = Buffer.from(this.#bits.buffer, this.#bits.byteOffset, this.#bits.byteLength).toString("base64");
		this.#filters.push({ capacity: this.#capacity, count: this.#count, bits });
		this.#bits = undefined;
	}
}

/**
 * Whether `id` may be among the ids `ids` holds: true for every id it holds,
 * and for a few others (about 0.8% for each full filter). The filters are
 * decoded once, here.
 */
export function readResumeIdSet(ids: ResumeIdSet): (id: string) => boolean {
	const filters = ids.filters.map(filter => Buffer.from(filter.bits, "base64"));
	return id => {
		const h1 = Bun.hash.murmur32v3(id, 0);
		const h2 = Bun.hash.murmur32v3(id, 1);
		return filters.some(bits => {
			const bitCount = bits.length * 8;
			for (let j = 0; j < ids.hashes; j++) {
				const bit = (h1 + j * h2) % bitCount;
				if ((bits[bit >> 3]! & (1 << (bit & 7))) === 0) return false;
			}
			return true;
		});
	};
}

/**
 * The cut of `compaction`, at `compactionIndex` on `path` (`path.length` for
 * one not appended yet): the first entry its context keeps
 * ({@link compactionKeptStart}), or the compaction itself where it keeps none
 * before it. Undefined where the file does not hold that entry.
 */
function cutOf(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIndex: number,
): Cut | undefined {
	const pathIndex = compactionKeptStart(path, compaction, compactionIndex);
	const fileIndex = pathIndex < path.length ? entries.indexOf(path[pathIndex]!) : entries.length;
	return fileIndex === -1 ? undefined : { pathIndex, fileIndex };
}

/**
 * The newest compaction on `path` with a record this build reads, of the
 * session, rules and memory reads `expected` names, whose cut lies at or
 * before `fileCut` in the file: its record and its cut. Its scope is every
 * entry before its cut, and the path's entries in that scope are those before
 * its cut on the path, the same on this path as on its own.
 */
function previousRecord(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	fileCut: number,
	expected: { readonly sessionId: string; readonly rules: string; readonly memory: ResumeMemoryReads },
): { record: ResumeRecord; cut: Cut } | undefined {
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index]!;
		if (entry.type !== "compaction") continue;
		const record = readResumeRecord(entry, expected.sessionId, expected);
		if (!record) continue;
		const cut = cutOf(entries, path, entry, index);
		if (cut !== undefined && cut.fileIndex <= fileCut) return { record, cut };
	}
	return undefined;
}

/**
 * Note `entry`, on the path, in the last use of each credential pin, as
 * `SessionManager.getCredentialPins` does: a pin starts at its time, and a
 * later assistant reply of its provider moves the time to the reply's.
 */
function notePinUse(pins: Map<string, number>, entry: SessionEntry): void {
	if (entry.type === "credential_pin") {
		pins.set(entry.provider, new Date(entry.timestamp).getTime());
	} else if (entry.type === "message" && entry.message.role === "assistant") {
		const lastUsedAt = pins.get(entry.message.provider);
		if (lastUsedAt !== undefined) pins.set(entry.message.provider, Math.max(lastUsedAt, entry.message.timestamp));
	}
}

/**
 * The kinds of `record`'s copies that took it past its cap, `bytes` of JSON
 * text: the largest kinds whose copies, left out, would bring it within the
 * cap, each with the bytes of its copies.
 */
function overflowedKinds(record: ResumeRecord, bytes: number): string[] {
	const byKind = new Map<string, number>();
	for (const carried of record.carried) {
		const kind = carryKindOf(carried.entry);
		byKind.set(kind, (byKind.get(kind) ?? 0) + Buffer.byteLength(stringifyDeepJson(carried) ?? "", "utf8"));
	}
	if (record.ids) byKind.set("ids (the id set)", jsonBytes(record.ids));
	const kinds: string[] = [];
	let left = bytes;
	for (const [kind, kindBytes] of [...byKind].sort((a, b) => b[1] - a[1])) {
		if (left <= RESUME_RECORD_MAX_BYTES) break;
		kinds.push(`${kind} (${kindBytes} bytes)`);
		left -= kindBytes;
	}
	return kinds;
}

/**
 * `record` with each copy of an entry the session holds (`held`) copied again from that entry (`copy`), with the
 * patches made to it since; a derived copy stays as it is. A full rewrite writes a compaction's record so, as it
 * writes each patch into its target's line.
 */
export function refreshedResumeRecord(
	record: ResumeRecord,
	held: (id: string) => SessionEntry | undefined,
	copy: (entry: SessionEntry) => SessionEntry,
): ResumeRecord {
	return {
		...record,
		carried: record.carried.map(item => {
			if (item.derived) return item;
			const entry = held(item.entry.id);
			return entry ? { ...item, entry: withoutRecord(copy(entry)) } : item;
		}),
	};
}

/**
 * Set `record` as `compaction.resume`, its copies (`carried`) held as
 * compressed JSON: a read of `carried` gives the list an earlier read parsed
 * while any reader still holds it, else parses a new one, and an assignment
 * holds the list it is given (a change made in place to a list read is not
 * held). The copies hold the bodies of entries before the cut, which a live
 * session keeps no string of (the cold entry store holds the rest of them);
 * the record's other fields are plain data.
 */
export function holdResumeRecord(compaction: CompactionEntry, record: ResumeRecord): void {
	const { carried, ...fields } = record;
	const held = fields as ResumeRecord;
	let bytes = Bun.deflateSync(Buffer.from(stringifyDeepJson(carried) ?? "[]", "utf8"));
	let parsed: WeakRef<ResumeCarriedEntry[]> | undefined;
	Object.defineProperty(held, "carried", {
		enumerable: true,
		configurable: true,
		get: () => {
			const read = parsed?.deref();
			if (read) return read;
			const list = JSON.parse(Buffer.from(Bun.inflateSync(bytes)).toString("utf8")) as ResumeCarriedEntry[];
			parsed = new WeakRef(list);
			return list;
		},
		set: (list: ResumeCarriedEntry[]) => {
			bytes = Bun.deflateSync(Buffer.from(stringifyDeepJson(list) ?? "[]", "utf8"));
			parsed = undefined;
		},
	});
	compaction.resume = held;
}
