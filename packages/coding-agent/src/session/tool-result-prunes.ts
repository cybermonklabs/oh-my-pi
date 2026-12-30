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
 * drawer, RPC subagent streaming) parse each line once as it lands and cannot
 * blank a line they already emitted, so they show pruned results in full.
 *
 * A later full rewrite folds the blanked content inline and keeps the records;
 * replaying a record over already-blanked content changes nothing.
 */
import { blankToolResult, type ToolResultPrune } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { logger } from "@oh-my-pi/pi-utils";
import type { FileEntry, FileEntryDraft, SessionEntryDraft, SessionHeader } from "./session-entries";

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
export function visitToolResultPrunes<
	Entry extends { readonly id: string; readonly type: string; readonly message?: { readonly role: string } },
>(
	entries: readonly (SessionHeader | Entry)[],
	targets: { get(id: string): Entry | undefined } | undefined,
	visit: (entry: Entry, result: ToolResultPruneRecord) => void,
): boolean {
	let lookup = targets;
	let blanked = false;
	for (const entry of entries) {
		if (entry.type !== "custom" || !("customType" in entry) || entry.customType !== TOOL_RESULT_PRUNE_CUSTOM_TYPE)
			continue;
		const data = "data" in entry ? entry.data : undefined;
		if (!isToolResultPruneData(data)) {
			logger.warn("Skipping malformed tool-result prune record", { id: entry.id });
			continue;
		}
		if (!lookup) {
			const byId = new Map<string, Entry>();
			for (const candidate of entries) if (candidate.type !== "session") byId.set(candidate.id, candidate as Entry);
			lookup = byId;
		}
		for (const result of data.results) {
			const target = lookup.get(result.entryId);
			if (target?.type !== "message" || target.message?.role !== "toolResult") {
				logger.warn("Tool-result prune record targets no tool result", { id: entry.id, target: result.entryId });
				continue;
			}
			visit(target, result);
			blanked = true;
		}
	}
	return blanked;
}

export function applyToolResultPrunes(
	entries: readonly FileEntryDraft[],
	targets?: { get(id: string): SessionEntryDraft | undefined },
	invalidate?: Parameters<typeof blankToolResult>[3],
): boolean {
	return visitToolResultPrunes<SessionEntryDraft>(entries, targets, (entry, result) => {
		if (entry.type === "message" && entry.message.role === "toolResult") {
			blankToolResult(entry.message, result.notice, result.prunedAt, invalidate);
		}
	});
}
