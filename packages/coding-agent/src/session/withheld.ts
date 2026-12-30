import { applyEntryPatches as applyWindowPatches } from "@oh-my-pi/pi-utils/entry-patches";
import {
	applyRecordsForReader as applyReaderRecords,
	applyWithheldResolutions as applyResolutions,
	isWithheldDecision,
	WITHHELD_ENTRY_CUSTOM_TYPE,
	type WithheldState,
} from "@oh-my-pi/pi-utils/session-reader-projection";
import { customMessageEntryMessage } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import { invalidSummaryIds } from "./compaction-provenance";
import { reconcileCompactionDerivedFields } from "./compaction-summary-entry";
import { applyEntryPatches, type EntryPatchTargets, WINDOW_ENTRY_PATCH_HOOKS } from "./entry-patches";
import type { FileEntry, SessionHeader, SessionMessageEntry } from "./session-entries";
import { observeSessionRead } from "./session-reader-census";
import { applyToolResultPrunes } from "./tool-result-prunes";

export * from "@oh-my-pi/pi-utils/session-reader-projection";

/** Use the journal replay on hydrated manager targets, keeping the manager's prune cache hooks. */
export function applyWithheldResolutions(entries: readonly FileEntry[], targets?: EntryPatchTargets): void {
	applyResolutions(entries, targets, applyPrunesForReader);
}

/** A reader's targets as session entries: no record targets the journal header. */
function sessionTargets(targets: { get(id: string): FileEntry | undefined }): EntryPatchTargets {
	return {
		get(id) {
			const entry = targets.get(id);
			return entry?.type === "session" ? undefined : entry;
		},
	};
}

function applyPrunesForReader(
	entries: readonly FileEntry[],
	targets?: { get(id: string): FileEntry | undefined },
): void {
	applyToolResultPrunes(entries, targets && sessionTargets(targets));
}

/** Message-only transcript consumers also show the placeholder for a withheld entry of any original type. */
export function transcriptMessageForReader(entry: FileEntry): SessionMessageEntry | undefined {
	if (entry.type === "message") return entry;
	if (entry.type !== "custom_message" || entry.customType !== WITHHELD_ENTRY_CUSTOM_TYPE) return undefined;
	const message = customMessageEntryMessage(entry);
	if (message) return { type: "message", id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp, message };
}

/** Identifies when a paged reader must replace the entries from its earlier pages. */
export function readerProjectionRevision(decisions: readonly FileEntry[], invalid: ReadonlySet<string>): string {
	const ids = decisions.filter(isWithheldDecision).map(entry => entry.id);
	return ids.length || invalid.size ? JSON.stringify([ids, [...invalid].sort()]) : "";
}

export interface SessionReaderProjection {
	state: WithheldState;
	invalid: ReadonlySet<string>;
	decisions: readonly FileEntry[];
}

export function readerJournalLineage(header: SessionHeader | undefined): readonly string[] {
	return header ? [header.id, ...(header.summaryJournalLineage ?? [])] : [];
}

/** Make fresh reader-owned entries effective and narrow what may leave the journal boundary. */
export function applyRecordsForReader(
	entries: FileEntry[],
	options?: Partial<SessionReaderProjection> & { window?: boolean },
): FileEntry[] {
	observeSessionRead("applyRecordsForReader");
	const lineage = readerJournalLineage(entries.find(entry => entry.type === "session"));
	return applyReaderRecords(entries, {
		...options,
		afterEffective: records => {
			for (const record of records) if (record.type === "compaction") reconcileCompactionDerivedFields(record);
		},
		invalid: options?.invalid ?? invalidSummaryIds(entries, { journalLineage: lineage }),
		applyPrunes: applyPrunesForReader,
		applyPatches: options?.window
			? (records, targets) =>
					applyWindowPatches(records, { ...WINDOW_ENTRY_PATCH_HOOKS, targets: sessionTargets(targets) })
			: (records, targets) => applyEntryPatches(records, sessionTargets(targets)),
	});
}
