/**
 * The session's usage totals, as its entry index (`SessionEntryIndex`) sums them, and the usage reducer that folds
 * them with the side calls of the context's usage window.
 */
import type { Usage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { setOwnField } from "./cold-entries";
import type { SessionEntry, UsageStatistics } from "./session-entries";
import { pastReducerBound, type SessionReducer } from "./session-reducers";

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
 * Add `entry`'s usage to `totals`, as the session's entry index (`SessionEntryIndex`) sums it. With `counted`, the
 * origins already counted, a recovery copy's usage (`copyOf`, which `SessionManager.appendEntryCopies` writes) counts
 * once per origin, `copyOf ?? id`, as journal-wide totals count it: the first entry of each origin is counted, and
 * its origin added to `counted`.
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

/**
 * State of {@link usageReducer}. Side-call counts are absolute: the number of side calls on the path before a place,
 * counting those a bounded state dropped ({@link offset}).
 */
export interface UsageReducerState {
	totals: UsageStatistics;
	/** The origins {@link totals} counted ({@link addEntryUsage}): every one, as a later copy may name any of them. */
	origins: Record<string, true>;
	/** Side calls on the path from {@link offset} on, in path order, as the window's reader adds them. */
	calls: Usage[];
	/** Side calls on the path before `calls[0]`, which a bounded state dropped. */
	offset: number;
	/** By entry on the path: side calls before its window boundary. A bounded state drops every prior position. */
	positions: Record<string, number>;
	/** The side calls before the newest window boundary. */
	boundary: number;
	/** The side calls before the current window. */
	start: number;
	/** Whether a bounded state dropped entry positions before its cut. */
	trimmed: boolean;
	/** A compaction whose first kept entry this state cannot place: its window is not known here. */
	lost?: string;
}

export interface UsageReducerAnswer {
	totals: UsageStatistics;
	activeModelUsage: Usage[];
}

/**
 * The session's usage totals ({@link SessionManager.getUsageStatistics}) and the side calls of the context's usage window
 * (`forEachActiveModelUsage` in session-stats.ts) as a fold: totals over every entry, side calls on the path.
 */
export const usageReducer: SessionReducer<UsageReducerState, UsageReducerAnswer> = {
	id: "core.usage",
	version: 3,
	scope: "file",
	retains:
		"the usage totals with the origins they counted, and the side calls from the newest usage window boundary, " +
		"without older entry positions",
	init: () => ({
		totals: emptyUsageStatistics(),
		origins: {},
		calls: [],
		offset: 0,
		positions: {},
		boundary: 0,
		start: 0,
		trimmed: false,
	}),
	step(state, entry, { onPath }) {
		addEntryUsage(state.totals, entry, state.origins);
		if (!onPath) return;
		setOwnField(state.positions, entry.id, state.boundary);
		if (entry.type === "model_usage") state.calls.push(entry.usage);
		const count = state.offset + state.calls.length;
		if (entry.type === "compaction") {
			const kept = entry.firstKeptEntryId;
			if (Object.hasOwn(state.positions, kept)) {
				state.start = state.positions[kept]!;
				delete state.lost;
			} else if (state.trimmed && kept !== "") {
				// The kept entry may lie before this state's window, or nowhere on the path: only the older entries tell.
				state.lost = entry.id;
			} else {
				state.start = count;
				delete state.lost;
			}
		} else if (entry.type === "reset_boundary") {
			state.start = count;
			delete state.lost;
		}
		if (isUsageWindowBoundary(entry)) state.boundary = count;
	},
	/**
	 * A record's compaction keeps the first entry from its cut, so its usage window starts at the newest window
	 * boundary before the cut: the side calls from there on are kept, and no entry's position (a later compaction that
	 * keeps an entry from before the cut throws the typed error).
	 */
	bound(state) {
		const from = state.boundary;
		const trimmed = state.trimmed || Object.keys(state.positions).length > 0;
		return {
			...state,
			calls: state.calls.slice(Math.max(from - state.offset, 0)),
			offset: Math.max(from, state.offset),
			positions: {},
			trimmed,
		};
	},
	read(state) {
		if (state.lost !== undefined) {
			throw pastReducerBound(usageReducer, `compaction ${state.lost} keeps an entry from before the usage window`);
		}
		if (state.start < state.offset) {
			throw pastReducerBound(usageReducer, "the usage window starts before the retained side calls");
		}
		return { totals: { ...state.totals }, activeModelUsage: state.calls.slice(state.start - state.offset) };
	},
	validate: (state): state is UsageReducerState =>
		isRecord(state) &&
		isRecord(state.totals) &&
		isRecord(state.origins) &&
		Array.isArray(state.calls) &&
		Number.isSafeInteger(state.offset) &&
		isRecord(state.positions) &&
		Number.isSafeInteger(state.boundary) &&
		Number.isSafeInteger(state.start) &&
		typeof state.trimmed === "boolean" &&
		(state.lost === undefined || typeof state.lost === "string"),
};
