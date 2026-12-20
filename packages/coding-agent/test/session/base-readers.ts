/**
 * The readers the session reducers replace, frozen as fork commit `e0e4177f` (the merge-base of this issue's head
 * with `origin/sami`) has them, so that a reducer's read is compared with the base's reader and not with the head's
 * own code: copied from that commit's sources, each named by the function it copies, or a whole module copied into
 * `base-e0e4177f/`. A reader whose source and whose callees' sources the head has not changed since the base is
 * imported from the head's module where the comparison uses it.
 */
import type { Usage } from "@oh-my-pi/pi-ai";
import type { DateCwdReminderPlacement } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { placementOfEntry } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import {
	type SessionEntry,
	TODO_HUD_STATE_CUSTOM_TYPE,
	todoSnapshotPhases,
	type UsageStatistics,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { movesConversation } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import type { IrcPeerRosterData } from "@oh-my-pi/pi-coding-agent/task/subagent-session-options";
import type { TodoHudVisibility } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import {
	parseLifecycleEvent,
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	type VibeSpawnLifecycleEvent,
	type VibeTombstoneReason,
} from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import type { VibeLifecycle, VibeLifecycleScope } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle-records";
import { isRecord } from "@oh-my-pi/pi-utils";

/** `conversationTip` of session-manager.ts at the base: the newest entry that moves the conversation, whole. */
export function baseConversationTip(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): SessionEntry | undefined {
	const branchTip = branch.findLast(movesConversation);
	return branchTip && branchTip === entries.findLast(movesConversation) ? branchTip : undefined;
}

/** `todoPhasesFingerprint` of todo.ts at the base. */
function todoPhasesFingerprint(phases: readonly TodoPhase[]): string {
	return JSON.stringify(
		phases.map(phase => ({
			name: phase.name,
			tasks: phase.tasks.map(task =>
				task.blocker === undefined
					? { content: task.content, status: task.status }
					: { content: task.content, status: task.status, blocker: task.blocker },
			),
		})),
	);
}

/** `getLatestTodoSnapshotIdentity` of todo.ts at the base. */
function getLatestTodoSnapshotIdentity(
	entries: SessionEntry[],
): { sourceEntryId: string; fingerprint: string } | undefined {
	let latest: TodoPhase[] | undefined;
	let sourceEntryId: string | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const phases = todoSnapshotPhases(entries[i]!) as TodoPhase[] | undefined;
		if (phases) {
			latest = phases;
			sourceEntryId = entries[i]!.id;
			break;
		}
	}
	if (!latest || !sourceEntryId) return undefined;
	return { sourceEntryId, fingerprint: todoPhasesFingerprint(latest) };
}

/** `getTodoHudVisibility` of todo.ts at the base, with its `hudChoiceOf`. */
export function baseTodoHudVisibility(
	entries: SessionEntry[],
	phases: readonly TodoPhase[],
): TodoHudVisibility | undefined {
	const snapshot = getLatestTodoSnapshotIdentity(entries);
	if (!snapshot || snapshot.fingerprint !== todoPhasesFingerprint(phases)) return undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.id === snapshot.sourceEntryId) break;
		if (entry.type !== "custom" || entry.customType !== TODO_HUD_STATE_CUSTOM_TYPE || !isRecord(entry.data)) continue;
		const data = entry.data;
		if (
			data.sourceEntryId === snapshot.sourceEntryId &&
			data.fingerprint === snapshot.fingerprint &&
			(data.visibility === "dismissed" || data.visibility === "revealed")
		)
			return data.visibility;
	}
	return undefined;
}

/** `getLatestTodoPhasesFromEntries` of todo.ts at the base, with its `clonePhases`. */
export function baseLatestTodoPhases(entries: SessionEntry[]): TodoPhase[] {
	for (let i = entries.length - 1; i >= 0; i--) {
		const phases = todoSnapshotPhases(entries[i]!) as TodoPhase[] | undefined;
		if (phases) {
			return phases.map(phase => ({
				name: phase.name,
				tasks: phase.tasks.map(task =>
					task.blocker !== undefined
						? { content: task.content, status: task.status, blocker: task.blocker }
						: { content: task.content, status: task.status },
				),
			}));
		}
	}
	return [];
}

/**
 * The placements the base's journal loads (`dateCwdPlacementsReducer` of date-cwd-reminder.ts at the base, version 1):
 * every placement on the branch since its last `/clear`, oldest first.
 */
export function baseDateCwdPlacements(path: readonly SessionEntry[]): DateCwdReminderPlacement[] {
	let placements: DateCwdReminderPlacement[] = [];
	for (const entry of path) {
		if (entry.type === "reset_boundary") placements = [];
		const placement = placementOfEntry(entry);
		if (placement) placements.push(placement);
	}
	return placements;
}

/**
 * `recordedIrcRosters` of subagent-session-options.ts at the base: the newest roster of each asked block the entries
 * record, the newest record winning, and every block key they record. The base asked by block and keyed it with
 * `ircRosterBlockKey`; the head's reducer is asked by key, so this takes the keys.
 */
export function baseRecordedIrcRosters(
	entries: readonly SessionEntry[],
	keys: readonly string[],
): { renders: Map<string, IrcPeerRosterData>; recorded: Set<string> } {
	const asked = new Set(keys);
	const renders = new Map<string, IrcPeerRosterData>();
	const recorded = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== "subagent-irc-roster" || !isRecord(entry.data)) continue;
		const { block, roster } = entry.data;
		if (typeof block !== "string" || !isRecord(roster)) continue;
		const { peers, parkedCount, omittedCount } = roster;
		if (
			!Array.isArray(peers) ||
			!peers.every(isRecord) ||
			typeof parkedCount !== "number" ||
			typeof omittedCount !== "number"
		)
			continue;
		recorded.add(block);
		if (asked.has(block)) renders.set(block, roster as unknown as IrcPeerRosterData);
	}
	return { renders, recorded };
}

/** A worker a Vibe parent may restore, as the base's runtime walk builds one (`VibeRestoreCandidate`). */
interface VibeRestoreCandidate {
	spawn: VibeSpawnLifecycleEvent;
	turnCount: number;
	lastActivityAt: number;
	inFlight: boolean;
	tombstoneReason?: VibeTombstoneReason;
}

/**
 * The base runtime's walks of a Vibe parent's lifecycle records (`VibeSessionRegistry`'s restore, `#persistedIds` and
 * `#hasInMemoryTombstone` in vibe/runtime.ts at the base): every entry for the ids, each worker's newest spawn and its
 * tombstone, and the branch for the workers spawned there, in the shape the head's reducer answers.
 */
export function baseVibeLifecycle(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
	scope: VibeLifecycleScope,
): VibeLifecycle {
	const events = (list: readonly SessionEntry[]) =>
		list.flatMap(entry => {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) return [];
			const event = parseLifecycleEvent(entry.data);
			return event && event.ownerId === scope.ownerId && event.parentSessionId === scope.parentSessionId
				? [{ entry, event }]
				: [];
		});
	const ids = new Set<string>();
	const spawns = new Map<string, VibeSpawnLifecycleEvent>();
	const terminal = new Map<string, VibeTombstoneReason>();
	for (const { event } of events(entries)) {
		ids.add(event.id);
		if (event.action === "spawn") spawns.set(event.id, event);
		else if (event.action === "tombstone") terminal.set(event.id, event.reason);
		else if (event.action === "tombstone-revoked" && terminal.get(event.id) === "mode-exit")
			terminal.delete(event.id);
	}
	const candidates = new Map<string, VibeRestoreCandidate>();
	for (const { entry, event } of events(branch)) {
		const time = Date.parse(entry.timestamp);
		if (event.action === "spawn") {
			candidates.set(event.id, {
				spawn: event,
				turnCount: 0,
				lastActivityAt: Number.isFinite(time) ? time : event.createdAt,
				inFlight: false,
			});
			continue;
		}
		const candidate = candidates.get(event.id);
		if (!candidate) continue;
		if (Number.isFinite(time)) candidate.lastActivityAt = time;
		if (event.action === "turn-started" && event.turn >= candidate.turnCount) {
			candidate.turnCount = event.turn;
			candidate.inFlight = true;
		} else if (event.action === "turn-settled" && event.turn >= candidate.turnCount) {
			candidate.turnCount = event.turn;
			candidate.inFlight = false;
		} else if (event.action === "tombstone") {
			candidate.tombstoneReason = event.reason;
		} else if (event.action === "tombstone-revoked" && candidate.tombstoneReason === "mode-exit") {
			delete candidate.tombstoneReason;
		}
	}
	return {
		ids: [...ids].sort(),
		terminal: [...terminal.keys()].map(id => ({ id, spawned: spawns.get(id)?.childSessionFile === `${id}.jsonl` })),
		candidates: [...candidates.values()].filter(candidate => !terminal.has(candidate.spawn.id)),
	};
}

/** `emptyUsageStatistics` of session-usage.ts at the base. */
function emptyUsageStatistics(): UsageStatistics {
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

/** `taskUsageFrom` of session-usage.ts at the base. */
function taskUsageFrom(details: unknown): Usage | undefined {
	if (details === null || typeof details !== "object") return undefined;
	const maybeUsage = (details as Record<string, unknown>).usage;
	return maybeUsage !== null && typeof maybeUsage === "object" ? (maybeUsage as Usage) : undefined;
}

/** `entryUsage` of session-usage.ts at the base. */
function entryUsage(entry: SessionEntry): Usage | undefined {
	if (entry.type === "model_usage") return entry.usage;
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (message.role === "assistant") return message.usage;
	if (message.role === "toolResult" && message.toolName === "task") return taskUsageFrom(message.details);
	return undefined;
}

/** `addUsage` of session-usage.ts at the base. */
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

/** `addEntryUsage` of session-usage.ts at the base: a copy's usage counts once per origin, `copyOf ?? id`. */
function addEntryUsage(totals: UsageStatistics, entry: SessionEntry, counted: Set<string>): void {
	const usage = entryUsage(entry);
	if (!usage) return;
	const origin = entry.copyOf ?? entry.id;
	if (counted.has(origin)) return;
	counted.add(origin);
	addUsage(totals, usage);
	if (entry.type === "message" && entry.message.role === "toolResult") {
		totals.subagentCost += usage.cost.total;
	}
}

/**
 * The session's usage totals as the base's `SessionEntryIndex.usageSnapshot` answers them: every entry of the file in
 * the order the index inserts them (`insert` calls `addEntryUsage` with the origins counted so far).
 */
export function baseUsageTotals(entries: readonly SessionEntry[]): UsageStatistics {
	const totals = emptyUsageStatistics();
	const counted = new Set<string>();
	for (const entry of entries) addEntryUsage(totals, entry, counted);
	return totals;
}

/** The usage origin an entry counts under, `copyOf ?? id`, where it carries usage. */
export function usageOriginOf(entry: SessionEntry): string | undefined {
	return entryUsage(entry) ? (entry.copyOf ?? entry.id) : undefined;
}
