/**
 * `tool_result_prune` records: how a session file remembers the tool results a
 * prune pass blanked in place.
 *
 * The per-turn prune passes blank stale tool results in memory and append one
 * record listing them ({@link toToolResultPruneData}), instead of republishing
 * the whole transcript. The original result line stays in the file, so every
 * reader that loads a whole session file calls {@link applyToolResultPrunes}:
 * `SessionManager` resume and `forkFrom`, `loadSessionMessagesReadOnly`
 * (`history://` for parked agents), and the HTML sub-session export. Where the
 * reader migrates and resolves blobs, it applies the records after migration
 * and before blob resolution, so a pruned result's blobs are never read. A
 * `SessionManager` that keeps the entries another writer appended to its file
 * works in the other order: it resolves their blob references first and then
 * applies the records among them to the entries it holds, so a pruned foreign
 * result's blobs are read once.
 *
 * Byte-offset tail readers (the Agent Hub transcript viewer, the collab agent
 * drawer, the RPC clients' subagent transcript reads) read a transcript in
 * windows: each window's records apply to its entries in journal order, and the
 * reader replays the records, in the same order, over entries of earlier windows
 * (`EntryPatchReplay`, which reads a prune as the patch that blanks the result).
 *
 * A later full rewrite folds the blanked content inline and keeps the records;
 * replaying a record over already-blanked content changes nothing.
 */
import { blankToolResult, type ToolResultPrune } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { logger } from "@oh-my-pi/pi-utils";
import {
	applyRecordsInJournalOrder,
	isToolResultPruneData,
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	type ToolResultPruneData,
} from "@oh-my-pi/pi-utils/session-reader-projection";
import { applyEntryPatches, type EntryPatchTargets } from "./entry-patches";
import type { FileEntry, SessionEntry } from "./session-entries";

export {
	isToolResultPruneData,
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	type ToolResultPruneData,
	type ToolResultPruneRecord,
} from "@oh-my-pi/pi-utils/session-reader-projection";

/** `data` of a `tool_result_prune` record that blanks no result. */
export const EMPTY_TOOL_RESULT_PRUNE_DATA: ToolResultPruneData = { results: [] };

/**
 * The `data` to persist for one prune pass. Copies each field explicitly, so a
 * field added to agent-core's in-memory {@link ToolResultPrune} does not
 * silently become part of the on-disk record.
 */
export function toToolResultPruneData(pruned: readonly ToolResultPrune[]): ToolResultPruneData {
	return { results: pruned.map(({ entryId, notice, prunedAt }) => ({ entryId, notice, prunedAt })) };
}

/**
 * The ids of the tool results a `tool_result_prune` record names: none for another entry, and none for a malformed
 * record, which a load skips.
 */
export function toolResultPruneTargets(entry: FileEntry): string[] {
	if (entry.type !== "custom" || entry.customType !== TOOL_RESULT_PRUNE_CUSTOM_TYPE) return [];
	return isToolResultPruneData(entry.data) ? entry.data.results.map(result => result.entryId) : [];
}

/**
 * Blank, in place, every tool result a `tool_result_prune` record in
 * `entries` names, so freshly loaded entries rebuild to the context the live
 * session had after its prune passes. `targets` finds the result a record
 * names; by default it is one of `entries`. Order-independent: a record may
 * precede its target. A malformed record, or a result whose target is missing
 * or not a tool result, is skipped with a warning. Returns whether any result
 * was blanked.
 */
export function applyToolResultPrunes(entries: readonly FileEntry[], targets?: EntryPatchTargets): boolean {
	let lookup = targets;
	let blanked = false;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== TOOL_RESULT_PRUNE_CUSTOM_TYPE) continue;
		if (!isToolResultPruneData(entry.data)) {
			logger.warn("Skipping malformed tool-result prune record", { id: entry.id });
			continue;
		}
		if (!lookup) {
			const byId = new Map<string, SessionEntry>();
			for (const candidate of entries) if (candidate.type !== "session") byId.set(candidate.id, candidate);
			lookup = byId;
		}
		for (const result of entry.data.results) {
			const target = lookup.get(result.entryId);
			if (target?.type !== "message" || target.message.role !== "toolResult") {
				logger.warn("Tool-result prune record targets no tool result", { id: entry.id, target: result.entryId });
				continue;
			}
			blankToolResult(target.message, result.notice, result.prunedAt);
			blanked = true;
		}
	}
	return blanked;
}

/**
 * Replay the `tool_result_prune` and `entry_patch` records of `entries` in journal order: a prune after a patch blanks
 * the patched result, and a patch after a prune sets its fields over the blank. `targets` finds the entry a record
 * names; by default it is one of `entries`. Returns whether a prune blanked a result and whether a patch set a field.
 */
export function applySessionRecords(
	entries: readonly FileEntry[],
	targets?: EntryPatchTargets,
): { pruned: boolean; patched: boolean } {
	let byId: Map<string, SessionEntry> | undefined;
	const lookup: EntryPatchTargets = targets ?? {
		get(id) {
			if (!byId) {
				byId = new Map();
				for (const entry of entries) if (entry.type !== "session") byId.set(entry.id, entry);
			}
			return byId.get(id);
		},
	};
	return applyRecordsInJournalOrder(
		entries,
		{
			prunes: records => applyToolResultPrunes(records, lookup),
			patches: records => applyEntryPatches(records, lookup),
		},
		lookup,
	);
}
