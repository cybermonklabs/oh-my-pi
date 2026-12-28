import { compactionRecordTargets } from "@oh-my-pi/pi-utils/session-summary-provenance";
import { coldSummaryTargetsMark } from "./cold-message";
import type { Journal } from "./compaction-summary-entry";

export {
	COMPACTION_INVALIDATED_CUSTOM_TYPE,
	compactionRecordTargets,
	coveredEntryIds,
	getLastCompactionRecordIndices,
	INVALIDATED_COMPACTION_CUSTOM_TYPE,
	invalidSummaryIds,
	recordProvenance,
	type SummaryProvenance,
} from "@oh-my-pi/pi-utils/session-summary-provenance";

/** Journal copies can read summaries from journals they descend from. */
export function summaryJournalLineage(
	currentId: string,
	journal: Journal,
	persistedAncestors: readonly string[] = [],
): string[] {
	const ancestors = new Set([currentId, ...persistedAncestors]);
	for (let parent = journal.copiedFrom; parent; parent = parent.copiedFrom) {
		if (parent.journalId !== undefined) ancestors.add(parent.journalId);
	}
	return [...ancestors];
}

/** {@link compactionRecordTargets} of `entry`: for a cold `custom` entry from its mark, so no record is read. */
export function summaryRecordTargets(entry: object): readonly string[] {
	return coldSummaryTargetsMark(entry) ?? compactionRecordTargets(entry);
}
