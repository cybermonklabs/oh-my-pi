/**
 * Which entries go cold ({@link coldBoundary}). The model context only needs
 * the entries of the current branch from the latest compaction's cut on
 * ({@link coldCutPathIndex}). An entry before the cut, or off the current
 * branch, goes cold, unless its kind keeps it whole wherever it lies or its
 * position on the path keeps it whole ({@link entriesKeptWholeOnPath}); from
 * the cut on, the records no context or turn reads go cold too, but for the
 * newest of a kind kept whole by position, as does a compaction older than
 * every compaction a context build reads. The kind rules are one table, keyed
 * by entry type and, for a `custom` entry, by `customType` ({@link coldKindOf});
 * the position rules follow it.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { CONTEXT_NOTES_ENTRY_TYPE, contextNotesEntriesRead } from "./context-notes";
import { SESSION_EXIT_CUSTOM_TYPE, TOOL_EXECUTION_START_CUSTOM_TYPE } from "./exit-diagnostics";
import { type CompactionAt, isRolloverRequestEntry, readableCompactionAt } from "./session-context";
import {
	type CompactionEntry,
	GOAL_COMPLETED_CUSTOM_TYPE,
	type SessionEntry,
	TITLE_CHANGE_ENTRY_TYPE,
	TODO_HUD_STATE_CUSTOM_TYPE,
	todoSnapshotPhases,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "./session-entries";

/** What an entry's kind says about where it lies. */
export interface ColdKind {
	/** It stays whole wherever it lies. */
	readonly wholeByKind: boolean;
	/**
	 * It goes to the store from the cut on too, unless kept whole by position
	 * ({@link entriesKeptWholeOnPath}): a record no turn reads, or one a newer
	 * entry of its kind supersedes, of which only the newest on the path is
	 * read whole.
	 */
	readonly storedPastCut: boolean;
	/**
	 * A `custom` type of the core that goes cold with every value but the tree
	 * fields, `customType` and a small `runtime` read back from the store
	 * however small. The `runtime` stays because `/session` reads it of every
	 * entry.
	 */
	readonly coreCustom: boolean;
}

const GOES_COLD: ColdKind = { wholeByKind: false, storedPastCut: false, coreCustom: false };
const KEPT_WHOLE: ColdKind = { wholeByKind: true, storedPastCut: false, coreCustom: false };
const STORED_PAST_CUT: ColdKind = { wholeByKind: false, storedPastCut: true, coreCustom: false };

/**
 * The `custom` type of the patch records that hold the new values of the
 * entries they patch, which a load applies to those entries; no turn reads
 * the records themselves.
 */
const PATCH_RECORD_CUSTOM_TYPE = "entry_patch";

/** The kind rules: by entry type, and for a `custom` entry by its `customType`. */
interface ColdKindTable {
	readonly entryTypes: ReadonlyMap<string, ColdKind>;
	readonly customTypes: ReadonlyMap<string, ColdKind>;
}

let coldKindTable: ColdKindTable | undefined;

function coldKinds(): ColdKindTable {
	// Built at the first lookup, not when this module loads: the modules that
	// define these types can still be loading then, in an import cycle through this one.
	coldKindTable ??= {
		entryTypes: new Map<string, ColdKind>([
			// The selections a resume restores: model of each role, thinking level,
			// service tier, TTSR rules, labels, credential pins, `/clear`
			// boundaries, usage, titles.
			["model_change", KEPT_WHOLE],
			["thinking_level_change", KEPT_WHOLE],
			["service_tier_change", KEPT_WHOLE],
			["ttsr_injection", KEPT_WHOLE],
			["label", KEPT_WHOLE],
			["credential_pin", KEPT_WHOLE],
			["reset_boundary", KEPT_WHOLE],
			["model_usage", KEPT_WHOLE],
			[TITLE_CHANGE_ENTRY_TYPE, KEPT_WHOLE],
			// Only the newest on the path is read whole; of an older one a resume
			// reads only its mode and the approved plan file it names, both in
			// memory (`COLD_APPROVED_PLAN_FILE`).
			["mode_change", STORED_PAST_CUT],
		]),
		customTypes: new Map<string, ColdKind>([
			[PATCH_RECORD_CUSTOM_TYPE, STORED_PAST_CUT],
			// A user's edit of the to-do list holds the whole list, of which the
			// restore reads only the newest snapshot on the path, kept whole by position.
			[USER_TODO_EDIT_CUSTOM_TYPE, { wholeByKind: false, storedPastCut: true, coreCustom: true }],
			// A tool start marker is read only for the calls left pending at the end
			// of the branch, which lie after the cut.
			[TOOL_EXECUTION_START_CUSTOM_TYPE, { wholeByKind: false, storedPastCut: false, coreCustom: true }],
			// A resume reads only the newest exit record's kind and how many tool
			// calls were pending, not their arguments.
			[SESSION_EXIT_CUSTOM_TYPE, STORED_PAST_CUT],
			// A goal's completion record holds the objective its mode changes hold.
			[GOAL_COMPLETED_CUSTOM_TYPE, STORED_PAST_CUT],
			// Only the newest to-do HUD choice on the path is read whole.
			[TODO_HUD_STATE_CUSTOM_TYPE, STORED_PAST_CUT],
			// The context reads only the notebook revisions it builds from, kept whole by position.
			[CONTEXT_NOTES_ENTRY_TYPE, GOES_COLD],
			// Stored by builds that send a resumed session its last system prompt again; nothing here reads it.
			["system-prompt", GOES_COLD],
		]),
	};
	return coldKindTable;
}

/**
 * What `entry`'s kind says about where it lies: a `custom` type the table
 * does not name is extension or feature state, kept whole; any other entry
 * type it does not name goes cold.
 */
export function coldKindOf(entry: SessionEntry): ColdKind {
	const kinds = coldKinds();
	if (entry.type === "custom") return kinds.customTypes.get(entry.customType) ?? KEPT_WHOLE;
	return kinds.entryTypes.get(entry.type) ?? GOES_COLD;
}

/** The compactions a context build on a path can start from. */
export interface ReadCompactions {
	/**
	 * The newest compaction on the path, the one a build with no model starts
	 * from, then the newest the model can replay when that is another one,
	 * each with its position on the path; null where the path has no
	 * compaction, or none the model can replay.
	 */
	readonly distinct: readonly (CompactionAt | null)[];
}

/** The kinds of entry the newest of which on a path is kept whole before the cut ({@link entriesKeptWholeOnPath}). */
export type KeptWholeKind = "sessionInit" | "modeChange" | "hudState" | "todo";

/** The {@link KeptWholeKind} of `entry`, undefined for none. */
export function keptWholeKindOf(entry: SessionEntry): KeptWholeKind | undefined {
	if (entry.type === "session_init") return "sessionInit";
	if (entry.type === "mode_change") return "modeChange";
	if (entry.type === "custom" && entry.customType === TODO_HUD_STATE_CUSTOM_TYPE) return "hudState";
	return todoSnapshotPhases(entry) ? "todo" : undefined;
}

/** Each entry of a branch by id: its index in the branch, undefined for an id no entry of the branch has. */
export interface BranchPositions {
	get(id: string): number | undefined;
}

/**
 * What the cold policy and the cut search read of a branch, kept with the branch by `SessionEntryIndex` so a reader
 * looks it up instead of scanning the branch. Positions are indices in the branch, -1 for none.
 */
export interface BranchFacts {
	/** The branch's compactions, oldest first. */
	readonly compactions: readonly number[];
	/** Each entry on the branch, by id. */
	readonly positions: BranchPositions;
	/** The newest entry of each {@link KeptWholeKind}. */
	readonly newestKept: Readonly<Record<KeptWholeKind, number>>;
	/** The newest `/clear` boundary. */
	readonly newestReset: number;
	/** The notebook entries a context build reads ({@link contextNotesEntriesRead}), newest first. */
	readonly notes: readonly number[];
	/** The rollover requests ({@link isRolloverRequestEntry}), oldest first. */
	readonly requests: readonly number[];
}

/** {@link BranchFacts.newestKept} of `path`, found by a walk back from its newest entry. */
export function newestKeptOnPath(path: readonly SessionEntry[]): Record<KeptWholeKind, number> {
	const newest: Record<KeptWholeKind, number> = { sessionInit: -1, modeChange: -1, hudState: -1, todo: -1 };
	for (let index = path.length - 1; index >= 0; index--) {
		if (newest.sessionInit !== -1 && newest.modeChange !== -1 && newest.hudState !== -1 && newest.todo !== -1) break;
		const entry = path[index]!;
		if (entry.type === "session_init") {
			if (newest.sessionInit === -1) newest.sessionInit = index;
		} else if (entry.type === "mode_change") {
			if (newest.modeChange === -1) newest.modeChange = index;
		} else if (entry.type === "custom" && entry.customType === TODO_HUD_STATE_CUSTOM_TYPE) {
			if (newest.hudState === -1) newest.hudState = index;
		} else if (newest.todo === -1 && todoSnapshotPhases(entry)) {
			newest.todo = index;
		}
	}
	return newest;
}

/**
 * Whether `facts` still hold for `entry`, at `position` on their branch, after a change of its values in place: what
 * kind of entry it is now agrees with what the facts recorded at its position (a compaction, the newest `/clear`
 * boundary, the newest of a {@link KeptWholeKind}, a rollover request). A notebook entry, now or as the facts recorded
 * it, never reads as holding: whether a build reads it depends on the revisions before it.
 */
export function branchFactsHoldFor(facts: BranchFacts, entry: SessionEntry, position: number): boolean {
	if (entry.type === "custom" && entry.customType === CONTEXT_NOTES_ENTRY_TYPE) return false;
	if (facts.notes.includes(position)) return false;
	if (entry.type === "reset_boundary" ? position > facts.newestReset : position === facts.newestReset) return false;
	if ((entry.type === "compaction") !== (newestBefore(facts.compactions, position + 1) === position)) return false;
	const kind = keptWholeKindOf(entry);
	for (const [held, at] of Object.entries(facts.newestKept)) {
		if (at === position ? held !== kind : held === kind && at < position) return false;
	}
	return isRolloverRequestEntry(entry) === (newestBefore(facts.requests, position + 1) === position);
}

/**
 * {@link ReadCompactions} of `path` for `model`. `facts`, kept with `path` ({@link BranchFacts}), spares the scan of
 * the entries between its compactions.
 */
export function readCompactions(
	path: readonly SessionEntry[],
	model: Model | undefined,
	facts?: BranchFacts,
): ReadCompactions {
	const newest = readableCompactionAt(path, undefined, facts?.compactions);
	const readable = model ? readableCompactionAt(path, model, facts?.compactions) : newest;
	return { distinct: readable?.entry === newest?.entry ? [newest] : [newest, readable] };
}

/**
 * Entries of `path` kept whole before the cut although their type is not:
 * the newest `session_init` (the contract a revived subagent rebuilds from),
 * the newest canonical to-do snapshot, a `todo` result that records the list
 * or a user's edit of it (what the to-do list restores from), the newest to-do
 * HUD choice and the newest mode change (what a resume restores; of an older
 * one a resume reads only its mode and the approved plan file it names, both
 * in memory: `COLD_APPROVED_PLAN_FILE` in cold-message.ts), the notebook revisions every
 * context build reads ({@link contextNotesEntriesRead}), and the request the
 * context of an `experimental-context-rollover` compaction takes from before
 * its kept entries ({@link compactionRolloverRequest}), for each of `compactions`.
 */
export function entriesKeptWholeOnPath(
	path: readonly SessionEntry[],
	compactions: ReadCompactions,
	facts?: BranchFacts,
): Set<SessionEntry> {
	const kept = new Set<SessionEntry>(facts ? facts.notes.map(index => path[index]!) : contextNotesEntriesRead(path));
	for (const index of Object.values(facts?.newestKept ?? newestKeptOnPath(path))) {
		if (index !== -1) kept.add(path[index]!);
	}
	for (const compaction of compactions.distinct) {
		const request = compaction ? compactionRolloverRequest(path, compaction.entry, compaction.index, facts) : -1;
		if (request !== -1) kept.add(path[request]!);
	}
	return kept;
}

/**
 * Index in `path` of the request the model context of `compaction`, at
 * `compactionIndex` on `path` (`path.length` for one not appended yet), takes
 * from before its kept entries, as `buildSessionContext` recovers it for an
 * `experimental-context-rollover` compaction: the newest request
 * ({@link isRolloverRequestEntry}) between the newest `/clear` boundary and
 * the compaction, when it lies before `firstKeptEntryId`. -1 for any other
 * compaction, and when a `/clear` boundary after the compaction starts the
 * context instead. `facts` as in {@link readCompactions}.
 */
export function compactionRolloverRequest(
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIndex: number,
	facts?: BranchFacts,
): number {
	if (!isRecord(compaction.details) || compaction.details.kind !== "experimental-context-rollover") return -1;
	const resetIndex = facts ? facts.newestReset : path.findLastIndex(entry => entry.type === "reset_boundary");
	if (resetIndex > compactionIndex) return -1;
	const firstKeptIndex = facts
		? (facts.positions.get(compaction.firstKeptEntryId) ?? -1)
		: path.findIndex(entry => entry.id === compaction.firstKeptEntryId);
	if (facts) {
		const request = newestBefore(facts.requests, compactionIndex);
		return request > resetIndex && request < firstKeptIndex ? request : -1;
	}
	for (let index = compactionIndex - 1; index > resetIndex; index--) {
		if (!isRolloverRequestEntry(path[index]!)) continue;
		return index < firstKeptIndex ? index : -1;
	}
	return -1;
}

/** The greatest of ascending `positions` below `before`, -1 for none. */
function newestBefore(positions: readonly number[], before: number): number {
	let low = 0;
	let high = positions.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (positions[middle]! < before) low = middle + 1;
		else high = middle;
	}
	return low === 0 ? -1 : positions[low - 1]!;
}

/**
 * Index on `path` of the first entry the context keeps from `compaction`, which
 * sits at `compactionIndex`: its `firstKeptEntryId`, or the entry after
 * `providerReplayThroughEntryId` when `firstKeptEntryId` is empty; the
 * compaction itself when neither lies before it. Entries before this index
 * reach the context only through the compaction's summary. The search runs
 * back from the compaction: what it keeps lies just before it, while the
 * history it summarized can be long.
 */
function compactionKeptStart(
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIndex: number,
): number {
	const { firstKeptEntryId, providerReplayThroughEntryId } = compaction;
	const keptId = firstKeptEntryId === "" ? providerReplayThroughEntryId : firstKeptEntryId;
	if (!keptId) return compactionIndex;
	for (let index = compactionIndex - 1; index >= 0; index--) {
		if (path[index].id === keptId) return keptId === firstKeptEntryId ? index : index + 1;
	}
	return compactionIndex;
}

/**
 * Index in `path` of the first entry the context keeps from `compaction`, at `compactionIndex` on `path`:
 * {@link compactionKeptStart}, looked up in `facts` when given. Ids are unique on a path, so the kept entry found
 * before the compaction there is the one the backward search finds.
 */
function keptStartOf(
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIndex: number,
	facts: BranchFacts | undefined,
): number {
	if (!facts) return compactionKeptStart(path, compaction, compactionIndex);
	const { firstKeptEntryId, providerReplayThroughEntryId } = compaction;
	const keptId = firstKeptEntryId === "" ? providerReplayThroughEntryId : firstKeptEntryId;
	if (!keptId) return compactionIndex;
	const at = facts.positions.get(keptId);
	if (at === undefined || at >= compactionIndex) return compactionIndex;
	return keptId === firstKeptEntryId ? at : at + 1;
}

/**
 * Index in `path` of the cut for the leaf that `path` ends at: the first entry
 * the context keeps ({@link compactionKeptStart}) of each of `compactions`,
 * whichever comes first. 0 (nothing cold) when the context uses no compaction.
 * `facts` as in {@link readCompactions}.
 */
export function coldCutPathIndex(
	path: readonly SessionEntry[],
	compactions: ReadCompactions,
	facts?: BranchFacts,
): number {
	let start = path.length;
	for (const compaction of compactions.distinct) {
		if (!compaction) return 0;
		start = Math.min(start, keptStartOf(path, compaction.entry, compaction.index, facts));
	}
	return start;
}

/**
 * Index in `entries` of the first entry kept by the compaction that is the last
 * of `entries`, for a load that has read the transcript up to that compaction:
 * the entry {@link compactionKeptStart} would find, searched only from `from`
 * on. A kept start before `from` gives `from`; a compaction whose kept entry
 * was not loaded keeps only itself.
 */
export function streamedKeptStart(
	entries: readonly SessionEntry[],
	compaction: CompactionEntry,
	from: number,
	isLoaded: (id: string) => boolean,
): number {
	const at = entries.length - 1;
	const { firstKeptEntryId, providerReplayThroughEntryId } = compaction;
	const keptId = firstKeptEntryId === "" ? providerReplayThroughEntryId : firstKeptEntryId;
	if (!keptId) return at;
	for (let index = at - 1; index >= from; index--) {
		if (entries[index]!.id !== keptId) continue;
		return keptId === firstKeptEntryId ? index : Math.min(index + 1, at);
	}
	return isLoaded(keptId) ? from : at;
}

/** Which entries are cold for one leaf and model. */
export interface ColdBoundary {
	/** By index in the entries it was computed for: 1 where the entry belongs in the store. */
	readonly cold: Uint8Array;
}

/** What {@link coldBoundary} decides each entry by, for one leaf and model ({@link coldRules}). */
export interface ColdRules {
	/** Index in the path of the cut; 0 (nothing cold on the path) when the context uses no compaction. */
	readonly cut: number;
	/** The entries kept whole by position ({@link entriesKeptWholeOnPath}), on either side of the cut; none without one. */
	readonly kept: ReadonlySet<SessionEntry>;
	/** Index in the path of the oldest compaction a build reads ({@link firstReadCompactionIndex}). */
	readonly firstReadCompaction: number;
}

/** The {@link ColdRules} of the leaf `path` ends at, for `model`. `facts` as in {@link readCompactions}. */
export function coldRules(path: readonly SessionEntry[], model: Model | undefined, facts?: BranchFacts): ColdRules {
	const compactions = readCompactions(path, model, facts);
	const cut = coldCutPathIndex(path, compactions, facts);
	return {
		cut,
		kept: cut > 0 ? entriesKeptWholeOnPath(path, compactions, facts) : new Set(),
		firstReadCompaction: cut > 0 ? firstReadCompactionIndex(path, compactions) : 0,
	};
}

/**
 * Whether `entry` belongs in the store under `rules`, as {@link coldBoundary} decides: `position` is its index on the
 * path the rules were found for, undefined for an entry off it.
 */
export function belongsColdUnder(rules: ColdRules, entry: SessionEntry, position: number | undefined): boolean {
	if (coldKindOf(entry).wholeByKind || rules.kept.has(entry)) return false;
	if (position === undefined) return true;
	if (position < rules.cut) return true;
	return (
		rules.cut > 0 &&
		(coldKindOf(entry).storedPastCut || (entry.type === "compaction" && position < rules.firstReadCompaction))
	);
}

/**
 * Which of `entries` (file order) belong in the store while the leaf ends
 * `path`: every entry except those the context reads (the current path from
 * the cut on, but the records no context or turn reads there:
 * {@link ColdKind.storedPastCut}, and a compaction older than every compaction a
 * build reads, as the stale entry a snapcompact frame rescue replaces), those
 * kept whole by kind (`wholeByKind` of {@link coldKindOf}) and those kept whole by
 * position on the path ({@link entriesKeptWholeOnPath}). An entry off the
 * current path is cold wherever it lies. `facts` as in {@link readCompactions}.
 */
export function coldBoundary(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	model: Model | undefined,
	facts?: BranchFacts,
): ColdBoundary {
	return coldBoundaryUnder(entries, path, coldRules(path, model, facts));
}

/** {@link coldBoundary} under `rules`, found for `path`. */
export function coldBoundaryUnder(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	rules: ColdRules,
): ColdBoundary {
	const { cut, firstReadCompaction } = rules;
	const whole = new Set(rules.kept);
	for (let index = cut; index < path.length; index++) {
		const entry = path[index]!;
		if (cut > 0 && (coldKindOf(entry).storedPastCut || (entry.type === "compaction" && index < firstReadCompaction)))
			continue;
		whole.add(entry);
	}
	const cold = new Uint8Array(entries.length);
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (!whole.has(entry) && !coldKindOf(entry).wholeByKind) cold[index] = 1;
	}
	return { cold };
}

/**
 * Index in `path` of the oldest of `compactions`, the oldest compaction a
 * context build reads: the newest compaction, or the newest the model can
 * replay when that one is older; a build for the model passes over those
 * between them, reading their preserved data. Nothing reads a compaction
 * before it but for its small values (the display transcript marks it
 * superseded).
 */
function firstReadCompactionIndex(path: readonly SessionEntry[], compactions: ReadCompactions): number {
	let first = path.length;
	for (const compaction of compactions.distinct) first = Math.min(first, compaction ? compaction.index : 0);
	return first;
}

/** Whether the entry at index `index` belongs in the store under `boundary`; an entry added since is whole. */
export function belongsCold(boundary: ColdBoundary, index: number): boolean {
	return boundary.cold[index] === 1;
}
