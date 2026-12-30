import {
	applyEntryPatches,
	entryPatchesOf,
	isEntryPatchRecord,
	isToolResultPruneData,
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
} from "./entry-patches";
import { cloneJsonTree } from "./json-clone";
import { observeSessionRead } from "./session-reader-census";
import { isRecord } from "./type-guards";

export const FORK_CONFLICT_CUSTOM_TYPE = "fork_conflict";
export const FORK_CONFLICT_RESOLVED_CUSTOM_TYPE = "fork_conflict_resolved";
export const COMPACTION_INVALIDATED_CUSTOM_TYPE = "compaction_invalidated";
export const WITHHELD_ENTRY_CUSTOM_TYPE = "withheld_entry";
export {
	isToolResultPruneData,
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	type ToolResultPruneData,
	type ToolResultPruneRecord,
} from "./entry-patches";

export interface ForkConflict {
	conflictId: string;
	entryId: string;
	journal: { path: string; sessionId: string };
	linePosition: number;
}

export type ForkConflictData = ForkConflict;

export interface ForkConflictResolvedData {
	conflictId: string;
	entryId: string;
	choice: "keep" | "retire" | "replace" | "take-left" | "release";
	fields?: Record<string, unknown>;
}

export interface WithheldState {
	open: Map<string, ForkConflict>;
	/** Includes stale and closed conflicts, whose records can still carry content. */
	conflictToEntry: Map<string, string>;
	/** Effects that precede a replacement and must not be replayed over its accepted body. */
	superseded?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface WithheldReplay<E extends object> extends WithheldState {
	entries: E[];
}

type WithheldDecisionRecord = {
	type: "custom";
	customType: typeof FORK_CONFLICT_CUSTOM_TYPE | typeof FORK_CONFLICT_RESOLVED_CUSTOM_TYPE;
	data?: unknown;
};

export function isWithheldDecision<E extends object>(entry: E): entry is E & WithheldDecisionRecord {
	return (
		isRecord(entry) &&
		entry.type === "custom" &&
		(entry.customType === FORK_CONFLICT_CUSTOM_TYPE || entry.customType === FORK_CONFLICT_RESOLVED_CUSTOM_TYPE)
	);
}

export function isForkConflictData(data: unknown): data is ForkConflictData {
	return (
		isRecord(data) &&
		typeof data.conflictId === "string" &&
		typeof data.entryId === "string" &&
		isRecord(data.journal) &&
		typeof data.journal.path === "string" &&
		typeof data.journal.sessionId === "string" &&
		typeof data.linePosition === "number" &&
		Number.isSafeInteger(data.linePosition) &&
		data.linePosition >= 0
	);
}

export function isForkConflictResolvedData(data: unknown): data is ForkConflictResolvedData {
	if (!isRecord(data) || typeof data.conflictId !== "string" || typeof data.entryId !== "string") return false;
	const { choice, fields } = data;
	if (choice === "keep" || choice === "release") return fields === undefined;
	if (choice !== "retire" && choice !== "replace" && choice !== "take-left") return false;
	// A rewrite can fold the fields into the entry while retaining the decision.
	return (
		fields === undefined ||
		(isRecord(fields) &&
			(fields.type === undefined || (typeof fields.type === "string" && fields.type !== "session")))
	);
}

export function withheldState(
	entries: readonly object[],
	onResolution?: (resolution: ForkConflictResolvedData, index: number) => void,
): WithheldState {
	const open = new Map<string, ForkConflict>();
	const conflictToEntry = new Map<string, string>();
	const replacements = new Map<string, number>();
	for (const [index, entry] of entries.entries()) {
		if (!isWithheldDecision(entry)) continue;
		const { customType, data } = entry;
		if (customType === FORK_CONFLICT_CUSTOM_TYPE && isForkConflictData(data)) {
			conflictToEntry.set(data.conflictId, data.entryId);
			open.set(data.entryId, data);
		} else if (customType === FORK_CONFLICT_RESOLVED_CUSTOM_TYPE && isForkConflictResolvedData(data)) {
			if (open.get(data.entryId)?.conflictId !== data.conflictId) continue;
			open.delete(data.entryId);
			if (data.fields) replacements.set(data.entryId, index);
			onResolution?.(data, index);
		}
	}
	if (replacements.size === 0) return { open, conflictToEntry };
	const superseded = new Map<string, ReadonlySet<string>>();
	for (const [index, entry] of entries.entries()) {
		if (!isRecord(entry) || entry.type !== "custom" || typeof entry.id !== "string") continue;
		const effects = isEntryPatchRecord(entry)
			? entryPatchesOf(entry)
			: entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE && isToolResultPruneData(entry.data)
				? entry.data.results
				: undefined;
		if (!effects) continue;
		const targets = new Set<string>();
		for (const { entryId } of effects) {
			const replacement = replacements.get(entryId);
			if (replacement !== undefined && index < replacement) targets.add(entryId);
		}
		if (targets.size) superseded.set(entry.id, targets);
	}
	return { open, conflictToEntry, superseded };
}

export interface ReplayTargets<E> {
	get(id: string): E | undefined;
}

function entryIndex<E extends object>(entries: readonly E[]): Map<string, E> {
	const index = new Map<string, E>();
	for (const entry of entries) {
		if (isRecord(entry) && entry.type !== "session" && typeof entry.id === "string") index.set(entry.id, entry);
	}
	return index;
}

/** Apply stored prunes to JSON entries owned by a reader without a live message cache. */
function applyStoredPrunes<E extends object>(entries: readonly E[], targets?: ReplayTargets<E>): void {
	for (const entry of entries) {
		if (!isRecord(entry) || entry.customType !== TOOL_RESULT_PRUNE_CUSTOM_TYPE || !isToolResultPruneData(entry.data))
			continue;
		targets ??= entryIndex(entries);
		for (const { entryId, notice, prunedAt } of entry.data.results) {
			const target = targets.get(entryId);
			if (!isRecord(target) || !isRecord(target.message) || target.message.role !== "toolResult") continue;
			target.message.content = [{ type: "text", text: notice }];
			target.message.prunedAt = prunedAt;
		}
	}
}

/** Replays one kind of record over the entries a journal's records name. */
export type RecordReplay<E> = (records: readonly E[], targets: ReplayTargets<E>) => unknown;

/**
 * Apply the `tool_result_prune` and `entry_patch` records of `entries` in journal order, so each acts on what the
 * records before it left: a prune after a patch blanks the patched result, and a patch after a prune sets its fields
 * over the blank (an entry's effective value applies its journal's records "in that journal's order", design 2).
 * Consecutive records of one kind replay together. `targets` finds the entry a record names; by default it is one of
 * `entries`. Returns whether the replay of each kind reported a change.
 */
export function applyRecordsInJournalOrder<E extends object>(
	entries: readonly E[],
	replay: { readonly prunes: RecordReplay<E>; readonly patches: RecordReplay<E> },
	targets?: ReplayTargets<E>,
): { pruned: boolean; patched: boolean } {
	// The reader census watches this replay: each caller of it can apply a journal's patch records.
	observeSessionRead("applyRecordsInJournalOrder");
	const result = { pruned: false, patched: false };
	let kind: "prunes" | "patches" | undefined;
	let run: E[] = [];
	const flush = () => {
		if (kind === undefined || run.length === 0) return;
		targets ??= entryIndex(entries);
		const changed = replay[kind](run, targets) === true;
		if (kind === "prunes") result.pruned ||= changed;
		else result.patched ||= changed;
		run = [];
	};
	for (const entry of entries) {
		const next = isEntryPatchRecord(entry)
			? "patches"
			: isRecord(entry) && entry.type === "custom" && entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE
				? "prunes"
				: undefined;
		if (next === undefined) continue;
		if (next !== kind) {
			flush();
			kind = next;
		}
		run.push(entry);
	}
	flush();
	return result;
}

/** Replays accepted decisions on raw bodies after ordinary patch and prune effects have been applied. */
export function applyWithheldResolutions<E extends object>(
	entries: readonly E[],
	targets?: ReplayTargets<E>,
	applyPrunes = applyStoredPrunes<E>,
): WithheldState {
	const lastReplacement = new Map<string, number>();
	const state = withheldState(entries, ({ entryId, fields }, index) => {
		if (!fields) return;
		targets ??= entryIndex(entries);
		const target = targets.get(entryId);
		if (!isRecord(target)) return;
		lastReplacement.set(entryId, index);
		if (typeof fields.type === "string") {
			for (const key of Object.keys(target)) {
				if (key !== "id" && key !== "parentId" && key !== "timestamp" && key !== "activeLeafId") delete target[key];
			}
		}
		for (const [key, value] of Object.entries(cloneJsonTree(fields))) {
			if (key !== "id" && key !== "parentId") {
				Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
			}
		}
	});
	if (!targets || lastReplacement.size === 0) return state;
	// A replacement takes precedence over older records. Later records still act on the new body.
	const trailing: E[] = [];
	for (const [index, entry] of entries.entries()) {
		if (!isRecord(entry) || entry.type !== "custom") continue;
		const followsReplacement = ({ entryId }: { entryId: string }) => {
			const replacement = lastReplacement.get(entryId);
			return replacement !== undefined && index > replacement;
		};
		if (isEntryPatchRecord(entry)) {
			const patches = entryPatchesOf(entry)?.filter(followsReplacement);
			if (patches?.length) trailing.push({ ...entry, data: { patches } });
		} else if (entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE && isToolResultPruneData(entry.data)) {
			const results = entry.data.results.filter(followsReplacement);
			if (results.length) trailing.push({ ...entry, data: { results } });
		}
	}
	applyRecordsInJournalOrder(
		trailing,
		{ prunes: applyPrunes, patches: (records, at) => applyEntryPatches(records, { targets: at }) },
		targets,
	);
	return state;
}

export function replayWithheld<E extends object>(entries: readonly E[]): WithheldReplay<E> {
	const effective = entries.map(entry => ({ ...entry }));
	return { entries: effective, ...applyWithheldResolutions(effective) };
}

export function withheldPlaceholderText(
	entryId: string,
	reason = "this session and the journal it left changed it in ways that cannot be merged safely",
): string {
	return `Entry ${entryId} withheld: ${reason}. See /withheld.`;
}

function entryIdentity(entry: Record<string, unknown>) {
	const { id, parentId, timestamp, activeLeafId } = entry;
	return { id, parentId, timestamp, ...(activeLeafId === undefined ? {} : { activeLeafId }) };
}

function narrowRecord<E extends object>(
	record: E & Record<string, unknown>,
	state: WithheldState,
	invalid: ReadonlySet<string> | undefined,
): E {
	const { open, conflictToEntry } = state;
	const { data, customType } = record;
	const replaceData = (data: unknown) => ({ ...entryIdentity(record), type: "custom", customType, data }) as E;
	const unresolved = () => replaceData({ withheld: "Record withheld because its target could not be resolved." });
	const isHidden = (id: string) => open.has(id) || invalid?.has(id) === true;
	const placeholder = (id: string) =>
		open.has(id) ? withheldPlaceholderText(id) : `Summary ${id} withheld because its inputs changed.`;
	if (customType === FORK_CONFLICT_RESOLVED_CUSTOM_TYPE) {
		if (!isForkConflictResolvedData(data)) return unresolved();
		const entryId = conflictToEntry.get(data.conflictId);
		if (entryId === undefined) return unresolved();
		if (!isHidden(entryId)) return entryId === data.entryId ? record : unresolved();
		return replaceData({ conflictId: data.conflictId, entryId, choice: data.choice, withheld: placeholder(entryId) });
	}
	const superseded = typeof record.id === "string" ? state.superseded?.get(record.id) : undefined;
	if (open.size === 0 && !invalid?.size && !superseded) return record;
	if (isEntryPatchRecord(record)) {
		const patches = entryPatchesOf(record);
		if (!patches) return unresolved();
		if (!patches.some(patch => isHidden(patch.entryId) || superseded?.has(patch.entryId))) return record;
		return replaceData({
			patches: patches
				.filter(patch => !superseded?.has(patch.entryId) || isHidden(patch.entryId))
				.map(patch =>
					isHidden(patch.entryId) ? { entryId: patch.entryId, withheld: placeholder(patch.entryId) } : patch,
				),
		});
	}
	if (customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE) {
		if (!isToolResultPruneData(data)) return unresolved();
		if (!data.results.some(result => isHidden(result.entryId) || superseded?.has(result.entryId))) return record;
		return replaceData({
			results: data.results
				.filter(result => !superseded?.has(result.entryId) || isHidden(result.entryId))
				.map(result =>
					isHidden(result.entryId)
						? { entryId: result.entryId, notice: placeholder(result.entryId), prunedAt: result.prunedAt }
						: result,
				),
		});
	}
	if (customType === FORK_CONFLICT_CUSTOM_TYPE) {
		if (!isForkConflictData(data)) return unresolved();
		const { conflictId, entryId, journal, linePosition } = data;
		return replaceData({
			conflictId,
			entryId,
			journal: { path: journal.path, sessionId: journal.sessionId },
			linePosition,
		});
	}
	if (customType === COMPACTION_INVALIDATED_CUSTOM_TYPE && isRecord(data) && Array.isArray(data.compactionIds)) {
		return replaceData({ compactionIds: data.compactionIds.filter(id => typeof id === "string") });
	}
	if (open.size === 0 || data === undefined) return record;
	// A record of a kind this projection does not know is withheld where its data names an entry a conflict withholds:
	// what it does to that entry cannot be resolved. A custom entry that names none (a notebook revision, a to-do edit,
	// an extension's state) is the session's own value, kept as it is.
	return namesAny(data, open) ? unresolved() : record;
}

/** Whether `data` contains one of `ids` as a key or value. Data that cannot be walked names one. */
function namesAny(data: unknown, ids: ReadonlyMap<string, unknown>): boolean {
	const seen = new Set<object>();
	const walk = (value: unknown): boolean => {
		if (typeof value === "string") return ids.has(value);
		if (value === null || typeof value !== "object") return false;
		if (seen.has(value)) return false;
		seen.add(value);
		return Array.isArray(value)
			? value.some(walk)
			: Object.entries(value).some(([key, field]) => ids.has(key) || walk(field));
	};
	try {
		return walk(data);
	} catch {
		return true;
	}
}

/** Project entries and the payloads of their records without changing the journal's objects. */
export function projectWithheld<E extends object>(
	entries: readonly E[],
	state = withheldState(entries),
	invalid?: ReadonlySet<string>,
): E[] {
	return entries.map(entry => {
		if (!isRecord(entry) || entry.type === "session") return entry;
		if (typeof entry.id === "string") {
			if (state.open.has(entry.id)) {
				return {
					...entryIdentity(entry),
					type: "custom_message",
					customType: WITHHELD_ENTRY_CUSTOM_TYPE,
					content: withheldPlaceholderText(entry.id),
					display: true,
					attribution: "agent",
				} as E;
			}
			if (invalid?.has(entry.id)) {
				const customType =
					entry.type === "branch_summary" ? "invalidated_branch_summary" : "invalidated_compaction";
				return { ...entryIdentity(entry), type: "custom", customType } as E;
			}
		}
		return entry.type === "custom" ? narrowRecord<E>(entry, state, invalid) : entry;
	});
}

export interface JournalReaderOptions<E extends object> {
	state?: WithheldState;
	invalid?: ReadonlySet<string>;
	/** Chronological deciding records, with ordinary records that target the window, from the full journal. */
	decisions?: readonly E[];
	/** Replays a run of `entry_patch` records; `targets` finds what they name across the whole window. */
	applyPatches?: RecordReplay<E>;
	applyPrunes?: (entries: readonly E[], targets?: ReplayTargets<E>) => unknown;
	afterEffective?: (entries: readonly E[]) => void;
}

export function applyRecordsForReader<E extends object>(entries: E[], options?: JournalReaderOptions<E>): E[] {
	const applyPrunes = options?.applyPrunes ?? applyStoredPrunes<E>;
	applyRecordsInJournalOrder(entries, {
		prunes: applyPrunes,
		patches: options?.applyPatches ?? ((records, targets) => applyEntryPatches(records, { targets })),
	});
	const state = options?.decisions
		? applyWithheldResolutions(options.decisions, entryIndex(entries), applyPrunes)
		: applyWithheldResolutions(entries, undefined, applyPrunes);
	options?.afterEffective?.(entries);
	return projectWithheld(entries, options?.state ?? state, options?.invalid);
}
