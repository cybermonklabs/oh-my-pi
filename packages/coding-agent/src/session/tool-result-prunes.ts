/**
 * `tool_result_prune` records: tool results a prune pass blanked in place, as
 * sessions of builds that write no `shake-delta-v1` for a prune hold them.
 *
 * The original result line stays in the file. Whole-file readers such as `loadSessionMessagesReadOnly`
 * (`history://` for parked agents) and HTML sub-session export use {@link applyToolResultPrunes}. The streamed loader
 * groups operations by target and uses {@link applyToolResultPruneTo}. Both run after migration and before blob
 * resolution, so a pruned result's blobs are never read. Adopting another writer's appended entries resolves their
 * blob references first and applies the prunes afterwards, so a pruned foreign result's blobs are read once.
 *
 * Byte-offset tail readers (the Agent Hub transcript viewer, the collab agent
 * drawer, RPC subagent streaming) parse each line once as it lands and cannot
 * blank a line they already emitted, so they show pruned results in full.
 *
 * A later full rewrite folds the blanked content inline and keeps the records;
 * replaying a record over already-blanked content changes nothing.
 */
import { blankToolResult } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { logger } from "@oh-my-pi/pi-utils";
import type { EntryPatchTargets } from "./entry-patches";
import type { CustomEntry, FileEntry, SessionEntry } from "./session-entries";

export const TOOL_RESULT_PRUNE_CUSTOM_TYPE = "tool_result_prune";

/** One blanked tool result as persisted in a prune record. */
export interface ToolResultPruneRecord {
	/** Id of the `toolResult` message entry to blank. */
	readonly entryId: string;
	/** Placeholder text that replaces the result's content. */
	readonly notice: string;
	/** `prunedAt` stamped on the result. */
	readonly prunedAt: number;
}

/** `data` of a `tool_result_prune` custom entry. */
export interface ToolResultPruneData {
	readonly results: readonly ToolResultPruneRecord[];
}

function isToolResultPruneRecord(value: unknown): value is ToolResultPruneRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		"entryId" in value &&
		typeof value.entryId === "string" &&
		"notice" in value &&
		typeof value.notice === "string" &&
		"prunedAt" in value &&
		typeof value.prunedAt === "number"
	);
}

export function isToolResultPruneData(value: unknown): value is ToolResultPruneData {
	return (
		typeof value === "object" &&
		value !== null &&
		"results" in value &&
		Array.isArray(value.results) &&
		value.results.every(isToolResultPruneRecord)
	);
}

/** Validate a prune record's data and warn once if the whole record must be skipped. */
export function toolResultPrunesOf(record: CustomEntry): readonly ToolResultPruneRecord[] | undefined {
	const { data } = record;
	if (isToolResultPruneData(data)) return data.results;
	logger.warn("Skipping malformed tool-result prune record", { id: record.id });
	return undefined;
}

/** Apply one validated result prune, warning if its target is missing or is not a tool result. */
export function applyToolResultPruneTo(
	record: CustomEntry,
	result: ToolResultPruneRecord,
	target: SessionEntry | undefined,
): boolean {
	if (target?.type !== "message" || target.message.role !== "toolResult") {
		logger.warn("Tool-result prune record targets no tool result", { id: record.id, target: result.entryId });
		return false;
	}
	blankToolResult(target.message, result.notice, result.prunedAt);
	return true;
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
		const results = toolResultPrunesOf(entry);
		if (!results) continue;
		if (!lookup) {
			const byId = new Map<string, SessionEntry>();
			for (const candidate of entries) if (candidate.type !== "session") byId.set(candidate.id, candidate);
			lookup = byId;
		}
		for (const result of results) {
			if (applyToolResultPruneTo(entry, result, lookup.get(result.entryId))) blanked = true;
		}
	}
	return blanked;
}
