/** The session's usage totals, as its entry index (`SessionEntryIndex`) sums them. */
import type { Usage } from "@oh-my-pi/pi-ai";
import { type AiuCall, callAiu } from "./aiu-billing";
import { setOwnField } from "./cold-entries";
import type { SessionEntry, UsageStatistics } from "./session-entries";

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
		aiuNano: 0,
		aiuUnknownCalls: 0,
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

/**
 * Add `entry`'s usage to `totals`, as the session's entry index (`SessionEntryIndex`) sums it, with the AI credits
 * its call was charged ({@link callAiu}). With `counted`, the origins already counted, a recovery copy's usage
 * (`copyOf`, which `SessionManager.appendEntryCopies` writes) counts once per origin, `copyOf ?? id`, as
 * journal-wide totals count it: the first entry of each origin is counted, and its origin added to `counted`.
 */
export function addEntryUsage(totals: UsageStatistics, entry: SessionEntry, counted?: Record<string, true>): void {
	const usage = entryUsage(entry);
	if (!usage) return;
	if (counted) {
		const origin = entry.copyOf ?? entry.id;
		if (Object.hasOwn(counted, origin)) return;
		setOwnField(counted, origin, true);
	}
	addUsage(totals, usage);
	// Completed `task` results carry the child's spend; tracked apart so the
	// status line can split the session's own cost from its subagents'.
	if (entry.type === "message" && entry.message.role === "toolResult") {
		totals.subagentCost += usage.cost.total;
	}
	// Credits count only where calls are recorded; a reset fork's copies had theirs cleared.
	const call: AiuCall | undefined =
		entry.type === "model_usage"
			? entry
			: entry.type === "message" && entry.message.role === "assistant"
				? entry.message
				: undefined;
	const aiu = call ? callAiu(call) : undefined;
	if (aiu === "unknown") totals.aiuUnknownCalls++;
	else if (aiu !== undefined) totals.aiuNano += aiu;
}

/** What `entry` alone adds to the totals, and the origin it counts once under: two equal results count the same. */
export function countedUsage(entry: SessionEntry): { origin: string; totals: UsageStatistics } {
	const totals = emptyUsageStatistics();
	addEntryUsage(totals, entry);
	return { origin: entry.copyOf ?? entry.id, totals };
}

/** Whether `entry` bounds the model calls a context's usage window counts before its first kept entry. */
export function isUsageWindowBoundary(entry: SessionEntry): boolean {
	return (
		entry.type === "message" ||
		entry.type === "custom_message" ||
		entry.type === "branch_summary" ||
		entry.type === "compaction" ||
		entry.type === "reset_boundary"
	);
}
