import { entryPatchesOf, isEntryPatchRecord } from "./entry-patches";
import {
	COMPACTION_INVALIDATED_CUSTOM_TYPE,
	isToolResultPruneData,
	isWithheldDecision,
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
} from "./session-reader-projection";
import { isRecord } from "./type-guards";

export { COMPACTION_INVALIDATED_CUSTOM_TYPE };
export const INVALIDATED_COMPACTION_CUSTOM_TYPE = "invalidated_compaction";

export interface SummaryProvenance {
	journalId: string;
	/** Entry id to the zero-based position of the last affecting record, or -1 for an inline value. */
	lastRecord: Record<string, number>;
}

type JournalEntry = Record<string, unknown> & { type: string; id: string };

function isJournalEntry(entry: object): entry is JournalEntry {
	return isRecord(entry) && typeof entry.type === "string" && entry.type !== "session" && typeof entry.id === "string";
}

function isSummary(entry: JournalEntry | undefined): entry is JournalEntry & { type: "compaction" | "branch_summary" } {
	return entry?.type === "compaction" || entry?.type === "branch_summary";
}

/** Targets of records whose effects can change a summary's inputs. */
export function compactionRecordTargets(entry: object): string[] {
	if (isEntryPatchRecord(entry)) return entryPatchesOf(entry)?.map(patch => patch.entryId) ?? [];
	if (isWithheldDecision(entry) && isRecord(entry.data) && typeof entry.data.entryId === "string") {
		return [entry.data.entryId];
	}
	if (isRecord(entry) && entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE && isToolResultPruneData(entry.data)) {
		return entry.data.results.map(result => result.entryId);
	}
	return [];
}

function provenanceOf(summary: JournalEntry): { journalId: string; lastRecord: Record<string, unknown> } | undefined {
	const value = summary.provenance;
	if (!isRecord(value) || typeof value.journalId !== "string" || !isRecord(value.lastRecord)) return undefined;
	if (
		!Object.values(value.lastRecord).every(
			position => typeof position === "number" && Number.isSafeInteger(position) && position >= -1,
		)
	) {
		return undefined;
	}
	return { journalId: value.journalId, lastRecord: value.lastRecord };
}

function entryIndex(entries: readonly object[]): Map<string, JournalEntry> {
	const byId = new Map<string, JournalEntry>();
	for (const entry of entries) if (isJournalEntry(entry)) byId.set(entry.id, entry);
	return byId;
}

function coverage(byId: ReadonlyMap<string, JournalEntry>, summary: JournalEntry): Set<string> {
	const recorded = provenanceOf(summary);
	if (recorded) return new Set(Object.keys(recorded.lastRecord));

	const path: JournalEntry[] = [];
	const seen = new Set<string>();
	for (let entry: JournalEntry | undefined = summary; entry && !seen.has(entry.id);) {
		path.push(entry);
		seen.add(entry.id);
		entry = typeof entry.parentId === "string" ? byId.get(entry.parentId) : undefined;
	}
	if (summary.type === "branch_summary") {
		// Legacy branch summaries name their new parent and leave the abandoned leaf implicit.
		const covered = new Set<string>();
		for (const entry of byId.values()) {
			if (entry.id === summary.id) break;
			if (!seen.has(entry.id)) covered.add(entry.id);
		}
		return covered;
	}

	path.reverse();
	const { firstKeptEntryId, providerReplayThroughEntryId, preserveData } = summary;
	const through =
		firstKeptEntryId === "" || (isRecord(preserveData) && preserveData.openaiRemoteCompaction !== undefined);
	const boundaryId = through ? providerReplayThroughEntryId : firstKeptEntryId;
	const end = path.length - 1;
	const boundary = path.findLastIndex((entry, index) => index < end && entry.id === boundaryId);
	const cut = boundary < 0 ? end : boundary + Number(through);
	const reset = path.findLastIndex(entry => entry.type === "reset_boundary");
	return new Set(path.slice(reset + 1, cut).map(entry => entry.id));
}

function coveredInputs(byId: ReadonlyMap<string, JournalEntry>, summary: JournalEntry): Set<string> {
	const covered = coverage(byId, summary);
	for (const id of covered) {
		const entry = byId.get(id);
		if (!isSummary(entry)) continue;
		for (const input of coverage(byId, entry)) if (input !== summary.id) covered.add(input);
	}
	return covered;
}

/** Input ids remain available even when a reader has only loaded a compaction's tail. */
export function coveredEntryIds(entries: readonly object[], summary: object): Set<string> {
	return isJournalEntry(summary) && isSummary(summary) ? coveredInputs(entryIndex(entries), summary) : new Set();
}

/**
 * Capture the accepted input positions when the summary is created. The ids are sorted, so a session that holds only a
 * compaction's tail, which finds the earlier inputs through that compaction's provenance after its own, writes the
 * same record as one that holds every entry.
 */
export function recordProvenance(args: {
	journalId: string;
	coveredEntryIds: Iterable<string>;
	lastRecordIndex: (entryId: string) => number;
}): SummaryProvenance {
	const ids = Array.from(args.coveredEntryIds).sort();
	return {
		journalId: args.journalId,
		lastRecord: Object.fromEntries(ids.map(id => [id, args.lastRecordIndex(id)])),
	};
}

export function getLastCompactionRecordIndices(entries: readonly object[]): Map<string, number> {
	const positions = new Map<string, number>();
	entries.forEach((entry, index) => {
		for (const target of compactionRecordTargets(entry)) positions.set(target, index);
	});
	return positions;
}

/**
 * Invalidity survives rewrites through markers, and legacy summaries still observe every later record.
 * `recordTargets` answers {@link compactionRecordTargets} for a holder that knows a record's targets without
 * reading its body (a cold session entry).
 */
export function invalidSummaryIds(
	entries: readonly object[],
	ctx: {
		journalLineage: readonly string[];
		pendingInvalid?: ReadonlySet<string>;
		recordTargets?: (entry: object) => readonly string[];
	},
): Set<string> {
	const recordTargets = ctx.recordTargets ?? compactionRecordTargets;
	const invalid = new Set(ctx.pendingInvalid);
	const laterTargets = new Set<string>();
	let byId: Map<string, JournalEntry> | undefined;
	for (let position = entries.length - 1; position >= 0; position--) {
		const entry = entries[position];
		if (!isJournalEntry(entry)) continue;
		if (isSummary(entry)) {
			const provenance = provenanceOf(entry);
			if (
				(provenance && ctx.journalLineage.length > 0 && !ctx.journalLineage.includes(provenance.journalId)) ||
				(laterTargets.size > 0 &&
					Array.from(coveredInputs((byId ??= entryIndex(entries)), entry)).some(id => laterTargets.has(id)))
			) {
				invalid.add(entry.id);
			}
		} else if (
			entry.type === "custom" &&
			entry.customType === COMPACTION_INVALIDATED_CUSTOM_TYPE &&
			isRecord(entry.data) &&
			Array.isArray(entry.data.compactionIds)
		) {
			for (const id of entry.data.compactionIds) if (typeof id === "string") invalid.add(id);
		}
		for (const target of recordTargets(entry)) laterTargets.add(target);
	}
	return invalid;
}
