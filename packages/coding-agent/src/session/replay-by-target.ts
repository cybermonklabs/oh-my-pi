import {
	type EntryPatchData,
	type EntryPatchRecord,
	entryPatchesOf,
	isEntryPatchRecord,
} from "@oh-my-pi/pi-utils/entry-patches";
import { coldEntryForPersistence } from "./cold-entries";
import { applyEntryPatchTo, SESSION_ENTRY_PATCH_HOOKS } from "./entry-patches";
import type { CustomEntry, FileEntry, SessionEntry } from "./session-entries";
import {
	applyToolResultPruneTo,
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	type ToolResultPruneData,
	toolResultPrunesOf,
} from "./tool-result-prunes";

/** A validated operation by its entry's position in the journal and its index within that entry. */
interface ReplayOperation {
	readonly record: number;
	readonly index: number;
}

interface TargetReplay {
	readonly prunes: ReplayOperation[];
	readonly patches: ReplayOperation[];
}

function rawReplayRecord<T extends FileEntry>(entry: T): T {
	return (coldEntryForPersistence(entry) ?? entry) as T;
}

/** Keep one source record across consecutive operations, even when it exceeds the cold store's cache. */
export function replayRecordReader(entries: readonly FileEntry[]): (record: number) => FileEntry {
	let lastPosition = -1;
	let lastRecord: FileEntry;
	return record => {
		if (record !== lastPosition) {
			lastRecord = rawReplayRecord(entries[record]!);
			lastPosition = record;
		}
		return lastRecord;
	};
}

/** Group replay by target, retaining only positions so cold records can release their payloads between reads. */
export function replayOperationsByTarget(entries: readonly FileEntry[]): Map<string, TargetReplay> {
	const targets = new Map<string, TargetReplay>();
	for (let record = 0; record < entries.length; record++) {
		const entry = entries[record]!;
		if (entry.type !== "custom") continue;
		let kind: keyof TargetReplay;
		let operations: readonly { readonly entryId: string }[] | undefined;
		if (entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE) {
			kind = "prunes";
			operations = toolResultPrunesOf(rawReplayRecord(entry));
		} else if (isEntryPatchRecord(entry)) {
			kind = "patches";
			operations = entryPatchesOf(rawReplayRecord(entry));
			if (!operations) SESSION_ENTRY_PATCH_HOOKS.onSkip?.({ reason: "malformed", recordId: entry.id });
		} else continue;
		if (!operations) continue;
		for (let index = 0; index < operations.length; index++) {
			const id = operations[index]!.entryId;
			let replay = targets.get(id);
			if (!replay) {
				replay = { prunes: [], patches: [] };
				targets.set(id, replay);
			}
			replay[kind].push({ record, index });
		}
	}
	return targets;
}

/** Apply a target's prunes and then its patches, in journal order within each group. */
export function applyTargetReplay(
	readRecord: (record: number) => FileEntry,
	target: SessionEntry | undefined,
	replay: TargetReplay,
): void {
	// The scan validated the records, and replay can neither edit a replay record nor move its position.
	for (const { record, index } of replay.prunes) {
		const entry = readRecord(record) as CustomEntry<ToolResultPruneData>;
		applyToolResultPruneTo(entry, entry.data!.results[index]!, target);
	}
	for (const { record, index } of replay.patches) {
		const entry = readRecord(record) as EntryPatchRecord;
		applyEntryPatchTo(entry, (entry.data as EntryPatchData).patches[index]!, target);
	}
}
