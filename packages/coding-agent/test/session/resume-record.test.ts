import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Model, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { findUnfinishedRecord, retainedEntryId, toCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import {
	findConversationRecall,
	findDeliveredRecallChanges,
	findPersistedRecall,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import {
	checkpointStartedAtFromEntry,
	completedRewindFromEntry,
	isSuccessfulCheckpointEntry,
} from "@oh-my-pi/pi-coding-agent/session/checkpoint-entries";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { approvedPlanFileOf } from "@oh-my-pi/pi-coding-agent/session/cold-message";
import {
	type CarryRuleSpec,
	carryOf,
	compactionRolloverRequest,
	registerCarryRule,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { getContextNotes } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import { readSessionExit } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	buildResumeRecord,
	RESUME_RECORD_MAX_BYTES,
	readResumeIdSet,
	readResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { readModelCandidatesEntry } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { buildSessionContext, getReadableCompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	entriesAfterLatestReset,
	RESUME_RECORD_VERSION,
	RESUME_STAND_IN_CUSTOM_TYPE,
	type ResumeRecord,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	extractSessionInit,
	SessionEntryIndex,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { promptDigestOfEntry, storedPromptOfEntry } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import {
	createTodoHudStateData,
	getLatestTodoPhasesFromEntries,
	getTodoHudVisibility,
} from "@oh-my-pi/pi-coding-agent/tools/todo";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const HOUR = 60 * 60 * 1000;
const NOW = Date.now();
/** A custom type of an extension that declares no carry rule: carried wherever it lies. */
const EXT_TYPE = "test.resume-record.ext-state";
/** A `custom_message` type an extension declares carried wherever it lies; one with no rule is carried so too. */
const NOTE_TYPE = "test.resume-record.note";
registerCarryRule(NOTE_TYPE, "all");
/** A `custom_message` type no rule names. */
const UNRULED_TYPE = "test.resume-record.unruled";

/** Usage whose cost is a binary fraction, so sums in any grouping are exact. */
function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: input + 3,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function assistant(text: string, provider: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider,
		model: "claude-sonnet-4-5",
		usage: usage(10, 0.25),
		stopReason: "stop",
		timestamp,
	};
}

function toolResult(toolName: string, details: unknown, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${toolName}-${timestamp}`,
		toolName,
		content: [{ type: "text", text: `${toolName} done` }],
		isError: false,
		details,
		timestamp,
	};
}

function user(text: string, timestamp: number) {
	return { role: "user" as const, content: text, timestamp };
}

/** Appends one entry of each kind a resume reads, and some it does not, at the leaf; returns the ids it names. */
function appendEveryKind(session: SessionManager, round: number) {
	const t = NOW + round * 1000;
	const ids: Record<string, string> = {};
	ids.user = session.appendMessage(user(`request ${round}`, t));
	ids.assistant = session.appendMessage(assistant(`answer ${round}`, "anthropic", t + 1));
	session.appendModelUsage(
		{
			purpose: "title",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: usage(5, 0.5),
			stopReason: "stop",
		},
		{ sessionId: session.getSessionId(), parentId: session.getLeafId() },
	);
	session.appendThinkingLevelChange(round % 2 ? "high" : "low");
	session.appendServiceTierChange({ openai: round % 2 ? "priority" : "flex" });
	session.appendTtsrInjection([`rule-${round}`]);
	session.appendCredentialPin("anthropic", `anthropic-${round}`);
	session.appendMessage(assistant(`pinned ${round}`, "anthropic", t + 2));
	session.appendModeChange("plan");
	session.appendModeChange("none", { approvedPlanFilePath: `/plans/${round}.md` });
	session.appendModeChange("goal", { goal: { objective: `goal ${round}` } });
	session.appendMessage(toolResult("todo", { op: "replace", phases: [{ name: `phase ${round}`, tasks: [] }] }, t + 3));
	session.appendCustomEntry("user_todo_edit", { phases: round % 2 ? [] : [{ name: `edited ${round}`, tasks: [] }] });
	session.appendCustomEntry(
		"todo_hud_state",
		createTodoHudStateData(session.getBranch(), getLatestTodoPhasesFromEntries(session.getBranch()), "dismissed"),
	);
	session.appendMessage(toolResult("checkpoint", { startedAt: `2026-01-0${round}T00:00:00.000Z` }, t + 4));
	session.appendCustomEntry("model-candidates", { selector: `candidates ${round}` });
	session.appendCustomEntry("provider-fallbacks", { version: 1, fallbacks: [] });
	session.appendCustomEntry("model-cooldown", {
		route: `anthropic/running-${round}`,
		untilMs: NOW + HOUR,
		cause: "rate",
	});
	session.appendCustomEntry("model-cooldown", {
		route: `anthropic/over-${round}`,
		untilMs: NOW - HOUR,
		cause: "rate",
	});
	session.appendCustomEntry("model_mention", {
		agent: `m${round}`,
		selector: `anthropic/claude-haiku-${round}`,
		name: `haiku ${round}`,
	});
	session.appendCustomEntry("experimental_context_notes", { version: 1, text: `notes ${round}` });
	session.appendCustomEntry("date-cwd-reminder", {
		conversation: "c",
		turn: `turn-${round}`,
		reminder: "today",
		placement: "prefix",
	});
	session.appendCustomEntry("system-prompt", {
		digest: `d${round % 2}`,
		blocks: [`prompt ${round}`],
		toolNames: [],
		xdevNames: [],
		skills: [],
		operatorDigest: "o",
	});
	// An append-only prompt record of the same digest, which `#storedPrompt` passes over.
	session.appendCustomEntry("system-prompt", { modelKey: "k", digest: `d${round % 2}`, blocks: [`append ${round}`] });
	session.appendCustomEntry("system-prompt-digest", `d${round % 2}`);
	session.appendCustomEntry("tool-definitions-digest", `t${round}`);
	session.appendCustomEntry("system-prompt-hold", { digest: `d${round % 2}`, since: round });
	session.appendCustomEntry("system-prompt-held-settings", {
		digest: `d${round % 2}`,
		hold: `h${round}`,
		settings: [],
	});
	session.appendCustomEntry("system-prompt-hold-end", { digest: `d${round % 2}` });
	session.appendCustomEntry("hindsight_retain", { version: 1, scope: `bank-${round % 2}`, lastEntryId: ids.user });
	session.appendCustomEntry("hindsight_retain_pending", {
		version: 1,
		scopeCodes: toCodes(`bank-${round % 2}`),
		firstEntryCodes: toCodes(ids.user),
		lastEntryCodes: toCodes(ids.assistant),
		transcriptParts: ["window"],
		documentTime: t,
		sourceTime: t,
		sessionIdCodes: toCodes(session.getSessionId()),
	});
	session.appendCustomEntry("memory_recall", { version: 1, scope: "memory", text: `recall ${round}`, memories: [] });
	session.appendCustomMessageEntry("memory-recall-changes", "changes", false, { scope: "memory", memories: [] });
	session.appendCustomEntry("session_exit", {
		reason: "exit",
		kind: "normal",
		recordedAt: new Date(t).toISOString(),
		pendingToolCalls: [],
	});
	session.appendCustomEntry("goal-completed", { objective: `goal ${round}` });
	session.appendCustomEntry("tool_execution_start", { toolCallId: `call-${round}`, toolName: "bash" });
	session.appendCustomEntry("plan-reference-prompt");
	session.appendCustomEntry(EXT_TYPE, { round });
	session.appendCustomMessageEntry("session-transfer", "moved", true, {
		kind: "arrived",
		fromCwd: `/host-${round}`,
		cwd: "/here",
	});
	ids.note = session.appendCustomMessageEntry(NOTE_TYPE, `note ${round}`, true);
	session.appendCustomMessageEntry(UNRULED_TYPE, `unruled ${round}`, true);
	session.appendLabelChange(ids.user, `label ${round}`);
	return ids;
}

/** The record of `compactionId` on the current path, and what a resume that reads only its cut on would read. */
function resumedView(session: SessionManager, compactionId: string) {
	const entries = session.getEntries();
	const path = session.getBranch();
	const compactionIndex = path.findIndex(entry => entry.id === compactionId);
	const compaction = path[compactionIndex] as CompactionEntry;
	const record = compaction.resume;
	if (!record) throw new Error(`compaction ${compactionId} has no resume record`);
	const pathCut = compactionKeptStart(path, compaction, compactionIndex);
	const fileCut = entries.indexOf(path[pathCut]!);
	const carriedOnPath = record.carried.filter(carried => carried.onPath);
	return {
		entries,
		path,
		record,
		/** The request a context-rollover compaction takes from before its cut, which only its record carries. */
		requestId: path[compactionRolloverRequest(path, compaction, compactionIndex)]?.id,
		pathCut,
		fileCut,
		/** The path a resume builds: the record's copies on the path, then the path from the cut on. */
		resumedPath: [...carriedOnPath.map(carried => carried.entry), ...path.slice(pathCut)],
		/** The `message` entries on the resumed path up to and including each of its entries. */
		resumedCounts: [
			...carriedOnPath.map(carried => carried.pathMessages!),
			...runningMessageCounts(path.slice(pathCut), record.pathMessageCount),
		],
		/** The entries a resume holds: the record's copies, then every entry from the cut on. */
		resumedEntries: [...record.carried.map(carried => carried.entry), ...entries.slice(fileCut)],
	};
}

function runningMessageCounts(entries: readonly SessionEntry[], from = 0): number[] {
	let count = from;
	return entries.map(entry => (entry.type === "message" ? ++count : count));
}

/**
 * A replay of the fallback restore read of an extension (`newestModelChange`): the newest model change on the
 * branch, the one before it, the change a run of live fallbacks before it started from, the thinking level in force
 * before that run (`"auto"` with none), and the newest thinking level.
 */
function fallbackRestoreView(branch: readonly SessionEntry[]) {
	const changeBefore = (end: number) =>
		branch.findLastIndex((entry, index) => index < end && entry.type === "model_change");
	const levelBefore = (end: number) => {
		const at = branch.findLastIndex((entry, index) => index < end && entry.type === "thinking_level_change");
		if (at < 0) return "auto";
		const entry = branch[at]!;
		const level = entry.type === "thinking_level_change" ? (entry.configured ?? entry.thinkingLevel) : undefined;
		return typeof level === "string" && level !== "" ? level : undefined;
	};
	const isLiveFallback = (entry: SessionEntry) =>
		entry.type === "model_change" && entry.role === "fallback" && entry.resolvedModelIsFallback === true;
	const at = changeBefore(branch.length);
	if (at < 0) return undefined;
	let start = at;
	for (let index = changeBefore(at); index >= 0 && isLiveFallback(branch[index]!); index = changeBefore(index)) {
		start = index;
	}
	return {
		entry: branch[at]!.id,
		previous: branch[changeBefore(at)]?.id,
		walkedFrom: branch[changeBefore(start)]?.id,
		walkedFromLevel: levelBefore(start),
		currentLevel: levelBefore(branch.length),
	};
}

/**
 * A replay of `SessionTools.#recordedHold`'s fold for `digest`: from the newest prompt digest record on the branch
 * naming another prompt, the earliest hold record of `digest` in file order, reset by a hold end of `digest`.
 */
function recordedHoldSince(branch: readonly SessionEntry[], entries: readonly SessionEntry[], digest: string) {
	const other = branch.findLastIndex(entry => {
		const recorded = promptDigestOfEntry(entry);
		return recorded !== null && recorded !== digest;
	});
	let since: number | undefined;
	for (let index = other < 0 ? 0 : entries.indexOf(branch[other]!) + 1; index < entries.length; index++) {
		const entry = entries[index]!;
		const data = dataOf(entry);
		if (isCustom("system-prompt-hold-end")(entry) && data.digest === digest) since = undefined;
		else if (isCustom("system-prompt-hold")(entry) && data.digest === digest && typeof data.since === "number") {
			since = Math.min(data.since, since ?? data.since);
		}
	}
	return since;
}

/** Each entry with its `parentId` set to the one before it, as a resume links the copies before the cut. */
function linked(entries: readonly SessionEntry[]): SessionEntry[] {
	return entries.map((entry, index) => ({ ...entry, parentId: index === 0 ? null : entries[index - 1]!.id }));
}

function usageOf(entries: readonly SessionEntry[]) {
	const index = new SessionEntryIndex();
	for (const entry of entries) index.insert(entry);
	return index.usageSnapshot();
}

/** `SessionManager.getCredentialPins` over `path`, starting from `seed`. */
function credentialPins(path: readonly SessionEntry[], seed = new Map<string, { hash: string; lastUsedAt: number }>()) {
	const pins = new Map([...seed].map(([provider, pin]) => [provider, { ...pin }]));
	for (const entry of path) {
		if (entry.type === "credential_pin") {
			pins.set(entry.provider, { hash: entry.hash, lastUsedAt: new Date(entry.timestamp).getTime() });
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const pin = pins.get(entry.message.provider);
			if (pin) pin.lastUsedAt = Math.max(pin.lastUsedAt, entry.message.timestamp);
		}
	}
	return pins;
}

/** `AgentSession`'s checkpoint rehydration over `path`, `counts` giving the path messages up to each entry. */
function checkpointState(path: readonly SessionEntry[], counts: readonly number[]) {
	let completed: unknown;
	let pending: { entryId: string; startedAt: string; messageCount: number } | undefined;
	path.forEach((entry, index) => {
		if (isSuccessfulCheckpointEntry(entry)) {
			completed = undefined;
			pending = {
				entryId: entry.id,
				startedAt: checkpointStartedAtFromEntry(entry) ?? entry.timestamp,
				messageCount: counts[index]!,
			};
			return;
		}
		const done = completedRewindFromEntry(entry);
		if (done) {
			completed = done;
			pending = undefined;
		}
	});
	return { completed, pending };
}

/** `AgentSession`'s plan approval: the newest mode change that enters plan mode or names an approved plan. */
function planApproval(path: readonly SessionEntry[]): string | null {
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index]!;
		if (entry.type !== "mode_change") continue;
		if (entry.mode === "plan" || entry.mode === "plan_paused") return null;
		const planFile = approvedPlanFileOf(entry);
		if (planFile !== null) return planFile;
	}
	return null;
}

const isType = (type: string) => (entry: SessionEntry) => entry.type === type;
/** An entry's type, and for a `custom` entry or a `custom_message` its `customType`. */
const kindOf = (entry: SessionEntry) =>
	entry.type === "custom" || entry.type === "custom_message" ? `${entry.type}:${entry.customType}` : entry.type;
/** The kinds the readers' selections keep past the carry rules (`selectCarried` in resume-record.ts). */
const READER_SELECTED: ReadonlySet<string> = new Set([
	"message",
	"model_usage",
	"compaction",
	"model_change",
	"thinking_level_change",
	"custom:memory_recall",
	"custom_message:memory-recall",
	"custom:hindsight_retain",
	"custom:hindsight_append",
	"custom:hindsight_retain_pending",
	"custom:hindsight_append_pending",
	"custom:tool_execution_start",
]);
const isCustom = (customType: string) => (entry: SessionEntry) =>
	(entry.type === "custom" || entry.type === "custom_message") && entry.customType === customType;
const dataOf = (entry: SessionEntry): Record<string, unknown> =>
	(entry.type === "custom" ? entry.data : entry.type === "custom_message" ? entry.details : {}) as Record<
		string,
		unknown
	>;
const ids = (entries: readonly SessionEntry[]) => entries.map(entry => entry.id);

/**
 * The record of `compactionId` gives a resume that reads only the entries from
 * the compaction's cut on what a full read gives each reader at open, and its
 * totals and copies are those of every entry before the cut.
 */
function expectResumeMatchesFullRead(session: SessionManager, compactionId: string): ResumeRecord {
	const view = resumedView(session, compactionId);
	const { entries, path, record, pathCut, fileCut, resumedPath, resumedEntries } = view;
	const scope = entries.slice(0, fileCut);
	const pathScope = path.slice(0, pathCut);

	// Totals: the scope's, and with the entries from the cut on, the session's.
	expect(record.version).toBe(RESUME_RECORD_VERSION);
	expect(record.entryCount).toBe(scope.length);
	expect(record.pathMessageCount).toBe(pathScope.filter(isType("message")).length);
	expect(record.usage).toEqual(usageOf(scope));
	expect(record.sessionId).toBe(session.getSessionId());
	const holdsId = readResumeIdSet(record.ids!);
	expect(scope.every(entry => holdsId(entry.id))).toBe(true);
	expect(record.ids!.filters.reduce((total, filter) => total + filter.count, 0)).toBe(scope.length);
	const tail = usageOf(entries.slice(fileCut));
	const total = session.getUsageStatistics();
	for (const key of Object.keys(total) as (keyof typeof total)[])
		expect(record.usage[key] + tail[key]).toBe(total[key]);

	// Copies: verbatim, marked on the path or not, with the path messages up to each.
	const pathIds = new Set(ids(pathScope));
	const counts = new Map(pathScope.map((entry, index) => [entry.id, runningMessageCounts(pathScope)[index]]));
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	for (const carried of record.carried) {
		const entry = byId.get(carried.entry.id)!;
		expect(entries.indexOf(entry)).toBeLessThan(fileCut);
		expect(carried.entry).toEqual(JSON.parse(JSON.stringify(entry)));
		expect(carried.onPath).toBe(pathIds.has(entry.id));
		expect(carried.pathMessages).toBe(carried.onPath ? counts.get(entry.id) : undefined);
		// Each copy is chosen by a carry rule, by a reader's selection (a message, a tool start marker after the newest
		// reply, a side call or the entry bounding the usage window, a model change of the fallback walk, a Hindsight
		// record, a recall or a hidden recall), or named by the compaction (the rollover request).
		expect(carryOf(entry).rule !== "none" || READER_SELECTED.has(kindOf(entry)) || entry.id === view.requestId).toBe(
			true,
		);
	}
	expect(ids(record.carried.map(carried => carried.entry))).toEqual(
		ids(scope).filter(id => record.carried.some(carried => carried.entry.id === id)),
	);

	// The model context, and each reader of the path at open.
	const resumedContext = buildSessionContext(linked(resumedPath), path.at(-1)!.id);
	expect(resumedContext).toEqual(buildSessionContext([...path], path.at(-1)!.id));
	const pinHashes = new Map<string, string>();
	for (const { entry, onPath } of record.carried) {
		if (onPath && entry.type === "credential_pin") pinHashes.set(entry.provider, entry.hash);
	}
	const seed = new Map(
		Object.entries(record.pinLastUsedAt).map(([provider, lastUsedAt]) => [
			provider,
			{ hash: pinHashes.get(provider)!, lastUsedAt },
		]),
	);
	expect(record.pinLastUsedAt).toEqual(
		Object.fromEntries([...credentialPins(pathScope)].map(([p, pin]) => [p, pin.lastUsedAt])),
	);
	expect(credentialPins(path.slice(pathCut), seed)).toEqual(session.getCredentialPins());
	expect(checkpointState(resumedPath, view.resumedCounts)).toEqual(checkpointState(path, runningMessageCounts(path)));
	expect(planApproval(resumedPath)).toBe(planApproval(path));
	expect(getLatestTodoPhasesFromEntries([...resumedPath])).toEqual(getLatestTodoPhasesFromEntries([...path]));
	expect(getContextNotes(resumedPath)).toEqual(getContextNotes(path));
	expect(readModelMentions(resumedPath)).toEqual(readModelMentions(path));
	expect(findPersistedRecall({ getBranch: () => [...resumedPath] }, "memory")).toEqual(
		findPersistedRecall({ getBranch: () => [...path] }, "memory"),
	);
	for (const pick of [
		isType("title_change"),
		isType("reset_boundary"),
		isType("mode_change"),
		isCustom("goal-completed"),
		isCustom("system-prompt-digest"),
		isCustom("tool-definitions-digest"),
	]) {
		expect(resumedPath.findLast(pick)?.id).toBe(path.findLast(pick)?.id);
	}
	const phases = getLatestTodoPhasesFromEntries([...path]);
	expect(getTodoHudVisibility([...resumedPath], phases)).toBe(getTodoHudVisibility([...path], phases));
	expect(readModelCandidatesEntry(resumedPath)).toEqual(readModelCandidatesEntry(path));
	expect(fallbackRestoreView(resumedPath)).toEqual(fallbackRestoreView(path));
	expect(findConversationRecall(resumedPath, () => "memory")).toEqual(findConversationRecall(path, () => "memory"));
	expect(findDeliveredRecallChanges(resumedPath, () => "memory")).toEqual(
		findDeliveredRecallChanges(path, () => "memory"),
	);
	for (const digest of new Set(path.flatMap(entry => promptDigestOfEntry(entry) ?? []))) {
		expect(recordedHoldSince(resumedPath, resumedEntries, digest)).toBe(recordedHoldSince(path, entries, digest));
	}
	const storedPrompts = (branch: readonly SessionEntry[]) => {
		const prompts = new Map<string, unknown>();
		for (const entry of branch) {
			const stored = storedPromptOfEntry(entry);
			if (stored) prompts.set(stored.digest, stored);
		}
		return prompts;
	};
	expect(storedPrompts(resumedPath)).toEqual(storedPrompts(path));
	expect(ids(entriesAfterLatestReset(resumedPath).filter(isCustom("date-cwd-reminder")))).toEqual(
		ids(entriesAfterLatestReset(path).filter(isCustom("date-cwd-reminder"))),
	);

	// Each reader of every branch at open.
	expect(path.map(readSessionExit).findLast(exit => exit)).toEqual(
		resumedPath.map(readSessionExit).findLast(exit => exit),
	);
	expect(lastSessionTransfer(resumedEntries)).toEqual(lastSessionTransfer(entries));
	expect(resumedEntries.findLast(isCustom("provider-fallbacks"))?.id).toBe(
		entries.findLast(isCustom("provider-fallbacks"))?.id,
	);
	expect(extractSessionInit(resumedEntries)).toEqual(extractSessionInit(entries));
	for (const scope of ["bank-0", "bank-1"]) {
		expect(retainedEntryId(resumedEntries, scope)).toBe(retainedEntryId(entries, scope));
		expect(findUnfinishedRecord(resumedEntries, scope)?.data).toEqual(findUnfinishedRecord(entries, scope)?.data);
	}
	const running = (all: readonly SessionEntry[]) =>
		ids(all.filter(entry => isCustom("model-cooldown")(entry) && Number(dataOf(entry).untilMs) > NOW));
	expect(running(resumedEntries)).toEqual(running(entries));
	const anywhere = [EXT_TYPE, NOTE_TYPE, UNRULED_TYPE];
	for (const customType of anywhere) {
		expect(ids(resumedEntries.filter(isCustom(customType)))).toEqual(ids(entries.filter(isCustom(customType))));
	}
	return record;
}

/**
 * A session with every entry kind, a side branch, a late usage record off the
 * path, and three compactions: two on the main line, one on a branch that
 * leaves the second. Each record is checked as it is written, but for those
 * written after `beforeSecondCompaction` changes the first record.
 */
async function generatedSession(options?: {
	beforeSecondCompaction?: (session: SessionManager, firstCompaction: string) => void;
}) {
	const session = SessionManager.inMemory();
	session.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: ["read"] });
	session.appendModelChange("anthropic/claude-sonnet-4-5");
	// Only here: a resume must carry it from before every cut.
	session.appendModelChange("anthropic/claude-haiku-4-5", "smol");
	session.appendCredentialPin("openai", "openai-pin");
	session.appendResetBoundary();
	await session.setSessionName("First title", "user");
	const first = appendEveryKind(session, 1);
	const mainTip = session.getLeafId()!;
	// A side branch whose newest-anywhere records stay off the path.
	session.branch(first.assistant);
	appendEveryKind(session, 2);
	session.branch(mainTip);
	// A late usage record on an older entry, off the path.
	session.appendModelUsage(
		{
			purpose: "late",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: usage(7, 0.125),
			stopReason: "stop",
		},
		{ sessionId: session.getSessionId(), parentId: first.user },
	);
	const third = appendEveryKind(session, 3);
	// A run of live fallbacks from the default model, each after a thinking level of its own.
	session.appendThinkingLevelChange("medium");
	session.appendModelChange("anthropic/claude-opus-4-1");
	session.appendThinkingLevelChange("xhigh");
	session.appendModelChange("openai/gpt-5", "fallback", true);
	session.appendThinkingLevelChange("low");
	session.appendModelChange("google/gemini-2.5-pro", "fallback", true);
	session.appendMessage(user("kept from here", NOW + 9000));
	const keptFirst = session.getLeafId()!;
	session.appendMessage(assistant("kept answer", "openai", NOW + 9001));
	const c1 = session.appendCompaction("summary one", undefined, keptFirst, 1000);
	const r1 = expectResumeMatchesFullRead(session, c1);

	appendEveryKind(session, 4);
	// A patch of a copy the first record holds, which the next record must carry patched.
	await session.patchEntries([{ entryId: third.note, entry: { content: "note 3, shortened" } }]);
	await session.setSessionName("Second title", "user");
	session.appendModelChange("anthropic/claude-opus-4-1");
	const branchPoint = session.appendMessage(user("branch from here", NOW + 9100));
	appendEveryKind(session, 5);
	// Newer than every checkpoint before the second cut: a resume from it reads the rewind as done.
	session.appendCustomMessageEntry("rewind-report", "rewound\nReport:\ndone", false, {
		startedAt: "2026-01-05T00:00:00.000Z",
		rewoundAt: "2026-01-05T00:01:00.000Z",
		report: "done",
	});
	session.appendMessage(user("kept two", NOW + 9200));
	const keptSecond = session.getLeafId()!;
	session.appendMessage(assistant("kept answer two", "anthropic", NOW + 9201));
	const checked = (compaction: string): ResumeRecord =>
		options?.beforeSecondCompaction
			? (session.getEntry(compaction) as CompactionEntry).resume!
			: expectResumeMatchesFullRead(session, compaction);
	options?.beforeSecondCompaction?.(session, c1);
	const c2 = session.appendCompaction("summary two", undefined, keptSecond, 1000);
	const r2 = checked(c2);

	// A branch that leaves the second compaction, compacted as a context rollover: its record builds on the first.
	session.branch(branchPoint);
	appendEveryKind(session, 6);
	session.appendMessage(user("the rollover request", NOW + 9300));
	session.appendMessage(assistant("working", "anthropic", NOW + 9301));
	const keptThird = session.appendMessage(assistant("still working", "anthropic", NOW + 9302));
	session.appendMessage(toolResult("bash", {}, NOW + 9303));
	const c3 = session.appendCompaction("summary three", undefined, keptThird, 1000, {
		details: { kind: "experimental-context-rollover" },
	});
	const r3 = checked(c3);
	return { session, c1, c2, c3, r1, r2, r3, branchPoint };
}

describe("compaction resume records", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("give a resume from the cut on what a full read derives, through branches and several compactions", async () => {
		const { session, c3, r1, r2, r3 } = await generatedSession();
		// The tail grows after the compaction: a resume then still reads what a full read does.
		appendEveryKind(session, 7);
		expectResumeMatchesFullRead(session, c3);

		// The copies follow the carry rules: the newest of a kind on the path, every running cooldown, never a label;
		// of the thinking levels, the newest and the one before each model change a fallback restore walks back through.
		const kinds = (record: ResumeRecord) => record.carried.map(carried => carryOf(carried.entry).kind);
		for (const record of [r1, r2, r3]) {
			expect(kinds(record)).not.toContain("label");
			expect(kinds(record)).not.toContain("model_usage");
			const changes = kinds(record).filter(kind => kind === "model_change").length;
			expect(kinds(record).filter(kind => kind === "thinking_level_change").length).toBeLessThanOrEqual(changes + 1);
			expect(
				record.carried.some(c => isCustom("model-cooldown")(c.entry) && Number(dataOf(c.entry).untilMs) < NOW),
			).toBe(false);
			const roles = record.carried.flatMap(({ entry }) =>
				entry.type === "model_change" ? [entry.role ?? "default"] : [],
			);
			expect(roles).toContain("smol");
		}
		// The context-rollover compaction carries the request its context takes from before its cut.
		const requests = (record: ResumeRecord) =>
			record.carried.flatMap(({ entry }) =>
				entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
			);
		expect(requests(r3)).toContain("the rollover request");
		const sizes = [r1, r2, r3].map(record => Buffer.byteLength(JSON.stringify(record), "utf8"));
		for (const size of sizes) expect(size).toBeLessThan(RESUME_RECORD_MAX_BYTES);
		console.log(`resume record sizes (bytes): ${sizes.join(", ")}`);
	});

	it("keeps what a fallback restore walks back through, as later changes go on from it", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-haiku-4-5", "smol");
		session.appendThinkingLevelChange("medium");
		session.appendModelChange("anthropic/claude-opus-4-1");
		session.appendThinkingLevelChange("xhigh");
		session.appendModelChange("openai/gpt-5", "fallback", true);
		session.appendMessage(assistant("on the first fallback", "openai", NOW));
		session.appendThinkingLevelChange("low");
		session.appendModelChange("google/gemini-2.5-pro", "fallback", true);
		const compaction = session.appendCompaction("one", undefined, session.appendMessage(user("kept", NOW + 1)), 10);
		expectResumeMatchesFullRead(session, compaction);
		// A third live fallback walks back through both before the cut to the default model.
		session.appendModelChange("openai/gpt-5-mini", "fallback", true);
		expectResumeMatchesFullRead(session, compaction);
		expect(fallbackRestoreView(session.getBranch())).toMatchObject({ walkedFromLevel: "xhigh" });
		// A change that is no fallback ends the walk at itself.
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		expectResumeMatchesFullRead(session, compaction);
	});

	it("carries a context-rollover compaction's request from before the previous record's cut", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		session.appendResetBoundary();
		const request = session.appendMessage(user("the long task", NOW));
		session.appendMessage(assistant("step 1", "anthropic", NOW + 1));
		const keptFirst = session.appendMessage(assistant("step 2", "anthropic", NOW + 2));
		const c1 = session.appendCompaction("one", undefined, keptFirst, 10);
		expectResumeMatchesFullRead(session, c1);
		session.appendMessage(assistant("step 3", "anthropic", NOW + 3));
		const keptSecond = session.appendMessage(assistant("step 4", "anthropic", NOW + 4));
		session.appendMessage(toolResult("bash", {}, NOW + 5));
		const c2 = session.appendCompaction("two", undefined, keptSecond, 10, {
			details: { kind: "experimental-context-rollover" },
		});
		const record = expectResumeMatchesFullRead(session, c2);
		expect(record.carried.find(c => c.entry.id === request)).toMatchObject({ onPath: true, pathMessages: 1 });
	});

	it("gives a model that cannot replay the newest compaction the context of the older compaction's record", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		session.appendMessage(user("first task", NOW));
		session.appendMessage(assistant("first answer", "anthropic", NOW + 1));
		const keptFirst = session.appendMessage(user("second task", NOW + 2));
		session.appendMessage(assistant("second answer", "anthropic", NOW + 3));
		const local = session.appendCompaction("local summary", undefined, keptFirst, 10);
		session.appendModelChange("openai/gpt-5");
		session.appendMessage(user("third task", NOW + 4));
		session.appendMessage(assistant("third answer", "openai", NOW + 5));
		const keptSecond = session.appendMessage(user("fourth task", NOW + 6));
		const remote = session.appendCompaction("remote summary", undefined, keptSecond, 10, {
			preserveData: {
				openaiRemoteCompaction: {
					provider: "openai",
					replacementHistory: [],
					compactionItem: { type: "compaction_summary" },
				},
			},
		});
		session.appendMessage(assistant("fourth answer", "openai", NOW + 7));
		expectResumeMatchesFullRead(session, local);
		expectResumeMatchesFullRead(session, remote);

		// Each model resumes from the newest compaction it can replay, with that compaction's record.
		const path = session.getBranch();
		const leaf = path.at(-1)!.id;
		const anthropic = { provider: "anthropic", api: "anthropic-messages" } as Model;
		const openai = { provider: "openai", api: "openai-responses" } as Model;
		const contexts = [];
		for (const [model, compactionId] of [
			[anthropic, local],
			[openai, remote],
		] as const) {
			expect(getReadableCompactionEntry(path, model)?.id).toBe(compactionId);
			const full = buildSessionContext([...path], leaf, undefined, { model });
			const { resumedPath } = resumedView(session, compactionId);
			expect(buildSessionContext(linked(resumedPath), leaf, undefined, { model })).toEqual(full);
			contexts.push(full);
		}
		expect(contexts[0]).not.toEqual(contexts[1]);
	});

	it("holds every id before the cut in a set well under the cap for 50,000 entries", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		for (let index = 1; index < 50_000; index++) session.appendMessage(user(`message ${index}`, NOW + index));
		const kept = session.appendMessage(user("kept", NOW + 50_000));
		const record = (session.getEntry(session.appendCompaction("summary", undefined, kept, 10)) as CompactionEntry)
			.resume!;
		const entries = session.getEntries();
		const holdsId = readResumeIdSet(record.ids!);
		expect(record.entryCount).toBe(50_000);
		expect(entries.slice(0, 50_000).every(entry => holdsId(entry.id))).toBe(true);

		const known = new Set(entries.map(entry => entry.id));
		let probes = 0;
		let falsePositives = 0;
		while (probes < 100_000) {
			const candidate = crypto.randomUUID().slice(0, 8);
			if (known.has(candidate)) continue;
			probes++;
			if (holdsId(candidate)) falsePositives++;
		}
		const rate = falsePositives / probes;
		const recordBytes = Buffer.byteLength(JSON.stringify(record), "utf8");
		const idBytes = Buffer.byteLength(JSON.stringify(record.ids), "utf8");
		console.log(
			`50,000 entries: record ${recordBytes} bytes, id set ${idBytes} bytes in ${record.ids!.filters.length} filters, ` +
				`false positives ${falsePositives} of ${probes} random 8-hex ids (${(rate * 100).toFixed(2)}%)`,
		);
		expect(rate).toBeLessThan(0.06);
		expect(recordBytes).toBeLessThan(RESUME_RECORD_MAX_BYTES / 2);
	});

	it("writes a record without its id set at 140,000 entries, naming the id set, and the next has none either", () => {
		const warn = vi.spyOn(logger, "warn");
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		for (let index = 1; index < 140_000; index++) session.appendMessage(user(`m${index}`, NOW + index));
		const kept = session.appendMessage(user("kept", NOW + 140_000));
		const first = session.getEntry(session.appendCompaction("one", undefined, kept, 10)) as CompactionEntry;
		const record = readResumeRecord(first, session.getSessionId())!;
		expect(record.entryCount).toBe(140_000);
		expect(record.ids).toBeUndefined();
		expect(record.carried.map(carried => carried.entry.type)).toContain("model_change");
		const call = warn.mock.calls.find(([message]) => String(message).includes("without its id set"));
		const { bytes, idSetBytes, capBytes } = call![1] as { bytes: number; idSetBytes: number; capBytes: number };
		expect(idSetBytes).toBeGreaterThan(capBytes);
		console.log(`140,000 entries: record ${bytes} bytes with its id set of ${idSetBytes} bytes; written without it`);

		const keptAgain = session.appendMessage(user("kept again", NOW + 140_001));
		const second = session.getEntry(session.appendCompaction("two", undefined, keptAgain, 10)) as CompactionEntry;
		expect(readResumeRecord(second, session.getSessionId())).toMatchObject({ entryCount: 140_002 });
		expect(second.resume!.ids).toBeUndefined();
	});

	it("names its session, and a record of another session is neither read nor built on", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(assistant("older", "anthropic", NOW));
		const first = session.getEntry(
			session.appendCompaction("one", undefined, session.appendMessage(user("kept", NOW + 1)), 10),
		) as CompactionEntry;
		expect(first.resume!.sessionId).toBe(session.getSessionId());
		expect(readResumeRecord(first, session.getSessionId())).toBeDefined();
		expect(readResumeRecord(first, "another-session")).toBeUndefined();
		// As a fork an older build copied would hold it: another session's record, with that session's totals.
		const copied = first.resume!;
		copied.sessionId = "another-session";
		copied.usage.input += 1000;
		first.resume = copied;
		const second = session.getEntry(
			session.appendCompaction("two", undefined, session.appendMessage(user("kept two", NOW + 2)), 10),
		) as CompactionEntry;
		const before = session.getEntries().slice(0, second.resume!.entryCount);
		expect(second.resume!.usage).toEqual(usageOf(before));
	});

	it("refuses a record with a negative or fractional count, an empty or short id set, or a copy past its counts", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(user("older", NOW));
		const compaction = session.getEntry(
			session.appendCompaction("one", undefined, session.appendMessage(user("kept", NOW + 1)), 10),
		) as CompactionEntry;
		const sessionId = session.getSessionId();
		expect(readResumeRecord(compaction, sessionId)).toBeDefined();
		const changed = (change: (record: ResumeRecord) => void) => {
			const record = structuredClone(compaction.resume!);
			change(record);
			return readResumeRecord({ ...compaction, resume: record }, sessionId);
		};
		expect(changed(record => (record.entryCount = -1))).toBeUndefined();
		expect(changed(record => (record.pathMessageCount = 0.5))).toBeUndefined();
		expect(changed(record => (record.ids!.filters = []))).toBeUndefined();
		expect(changed(record => (record.ids!.filters[0]!.bits = ""))).toBeUndefined();
		expect(changed(record => (record.ids!.filters[0]!.count += 1))).toBeUndefined();
		expect(changed(record => (record.usage.cost = Number.NaN))).toBeUndefined();
		const pastCount = changed(record => {
			const timestamp = new Date(NOW).toISOString();
			const entry: SessionEntry = {
				type: "custom",
				customType: EXT_TYPE,
				id: "copy0001",
				parentId: null,
				timestamp,
			};
			record.carried = [{ entry, onPath: true, pathMessages: record.pathMessageCount + 1 }];
		});
		expect(pastCount).toBeUndefined();
		// A record without its id set (one past its cap) is read: the older entries load before an id is minted.
		expect(changed(record => delete record.ids)).toBeDefined();
	});

	it("carries an extension's records by the key and expiry it declares", () => {
		const keyed = "test.resume-record.keyed";
		const ledger = "test.resume-record.ledger";
		const bounded = "test.resume-record.bounded";
		registerCarryRule(keyed, "newest-on-path", { key: "peer" });
		registerCarryRule(ledger, "all", { maxAgeMs: HOUR });
		registerCarryRule(bounded, "all", { untilField: "until" });
		const session = SessionManager.inMemory();
		const peerA1 = session.appendCustomMessageEntry(keyed, "a1", false, { peer: "a" });
		const peerB = session.appendCustomMessageEntry(keyed, "b", false, { peer: "b" });
		const peerA2 = session.appendCustomMessageEntry(keyed, "a2", false, { peer: "a" });
		const fresh = session.appendCustomEntry(ledger, {});
		const stale = session.appendCustomEntry(ledger, {});
		const staleEntry = session.getEntry(stale)!;
		staleEntry.timestamp = new Date(NOW - 2 * HOUR).toISOString();
		const running = session.appendCustomEntry(bounded, { until: NOW + HOUR });
		const ended = session.appendCustomEntry(bounded, { until: NOW - HOUR });
		const compaction = session.getEntry(
			session.appendCompaction("one", undefined, session.appendMessage(user("kept", NOW)), 10),
		) as CompactionEntry;
		const carried = compaction.resume!.carried.map(item => item.entry.id);
		expect(carried).toEqual(expect.arrayContaining([peerB, peerA2, fresh, running]));
		expect(carried).not.toContain(peerA1);
		expect(carried).not.toContain(stale);
		expect(carried).not.toContain(ended);
		expect(() => registerCarryRule(keyed, "newest", { maxAgeMs: -1 })).toThrow("positive number");
	});

	it("builds a second compaction's record from the first one's", async () => {
		const marker = "fake0001";
		const { session, c2 } = await generatedSession({
			beforeSecondCompaction: (current, c1) => {
				// Only the first record holds this copy and these totals: a record built anew could not have them.
				const compaction = current.getEntry(c1) as CompactionEntry;
				const record = compaction.resume!;
				const timestamp = new Date(NOW).toISOString();
				record.carried = [
					...record.carried,
					{
						entry: { type: "custom", customType: EXT_TYPE, id: marker, parentId: null, timestamp, data: {} },
						onPath: false,
					},
				];
				record.usage.input += 1000;
				compaction.resume = record;
			},
		});
		const second = (session.getEntry(c2) as CompactionEntry).resume!;
		expect(second.carried.map(carried => carried.entry.id)).toContain(marker);
		expect(second.usage.input).toBe(usageOf(session.getEntries().slice(0, second.entryCount)).input + 1000);
	});

	it("builds the same record from the previous one as from every entry before the cut", async () => {
		const { session, c2 } = await generatedSession();
		const compaction = session.getEntry(c2) as CompactionEntry;
		// The session as the second compaction found it, with no compaction holding a record.
		const held = session.getEntries();
		const stripped = held.slice(0, held.indexOf(compaction)).map(entry => {
			if (entry.type !== "compaction") return entry;
			const { resume: _resume, ...rest } = entry;
			return rest;
		});
		const byId = new Map(stripped.map(entry => [entry.id, entry]));
		const path = session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!);
		const anew = buildResumeRecord({
			sessionId: session.getSessionId(),
			entries: stripped,
			path,
			compaction: { ...compaction, resume: undefined },
			copy: entry => JSON.parse(JSON.stringify(entry)),
			now: NOW,
		});
		expect(anew).toEqual(compaction.resume);
	});

	it("leaves out a record over 256 KiB and names the kinds that overflowed", () => {
		const warn = vi.spyOn(logger, "warn");
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		session.appendCustomEntry("test.resume-record.large", { text: "x".repeat(300 * 1024) });
		session.appendMessage(user("kept", NOW));
		const kept = session.getLeafId()!;
		const id = session.appendCompaction("summary", undefined, kept, 10);
		const compaction = session.getEntry(id) as CompactionEntry;
		expect(compaction.resume).toBeUndefined();
		expect(Object.hasOwn(compaction, "resume")).toBe(false);
		const call = warn.mock.calls.find(([message]) => String(message).includes("resume record"));
		expect(call?.[1]).toMatchObject({ kinds: [expect.stringContaining("custom:test.resume-record.large")] });

		// The next compaction, with nothing to build on, reads every entry before its cut, and is over the cap too.
		session.appendMessage(user("later", NOW + 1));
		const later = session.appendCompaction("summary two", undefined, session.getLeafId()!, 10);
		expect((session.getEntry(later) as CompactionEntry).resume).toBeUndefined();
	});

	it("writes a compaction without its record, naming the entry, when an entry before the cut cannot be copied", async () => {
		using dir = TempDir.createSync("@omp-resume-record-uncopied-");
		const file = path.join(dir.path(), "session.jsonl");
		const timestamp = new Date(NOW).toISOString();
		const image: ImageContent = {
			type: "image",
			data: Buffer.alloc(3000, 7).toString("base64"),
			mimeType: "image/png",
		};
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: path.basename(dir.path()),
			timestamp,
			cwd: dir.path(),
		};
		const lines = [
			header,
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "look at this" }, image], timestamp: NOW },
			},
			{ type: "message", id: "a1", parentId: "u1", timestamp, message: assistant("seen", "anthropic", NOW + 1) },
			{ type: "message", id: "u2", parentId: "a1", timestamp, message: user("kept", NOW + 2) },
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const open = () => SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
		const manager = await open();
		const warn = vi.spyOn(logger, "warn");
		// A full disk under the blob store: the image of `u1` cannot be stored, so `u1`'s line cannot be written.
		const put = vi.spyOn(BlobStore.prototype, "putSync").mockImplementation(() => {
			throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		});

		const id = manager.appendCompaction("summary", undefined, "u2", 1000);
		expect(put).toHaveBeenCalled();
		expect(Object.hasOwn(manager.getEntry(id)!, "resume")).toBe(false);
		const call = warn.mock.calls.find(([message]) => String(message).includes("without its resume record"));
		expect(call?.[0]).toContain("entry u1 (message)");
		expect(call?.[1]).toMatchObject({ entryId: "u1", kind: "message", error: expect.stringContaining("ENOSPC") });
		manager.appendMessage(assistant("after", "anthropic", NOW + 3));
		const whole = JSON.parse(JSON.stringify(manager.getEntries()));
		const context = manager.buildSessionContext();
		vi.restoreAllMocks();
		await manager.close();

		// No compaction in the file carries a record, so a resume reads the whole session, and gives what it held.
		const written = (await Bun.file(file).text())
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as SessionEntry | SessionHeader)
			.filter(entry => entry.type === "compaction");
		expect(written.map(entry => entry.id)).toEqual([id]);
		expect(Object.hasOwn(written[0]!, "resume")).toBe(false);
		const resumed = await open();
		expect(JSON.parse(JSON.stringify(resumed.getEntries()))).toEqual(whole);
		expect(resumed.buildSessionContext()).toEqual(context);
		await resumed.close();
	});

	it("writes a compaction without its record, naming the rule, when an extension's carry function throws", () => {
		const warn = vi.spyOn(logger, "warn");
		const broken = (part: string) => () => {
			throw new Error(`${part} broke`);
		};
		const rules: [string, "accepts" | "key" | "project" | "fold", CarryRuleSpec][] = [
			["test.resume-record.throwing-accepts", "accepts", { rule: "newest", accepts: broken("accepts") }],
			["test.resume-record.throwing-key", "key", { rule: "newest", key: broken("key") }],
			["test.resume-record.throwing-project", "project", { rule: "all", project: broken("project") }],
			["test.resume-record.throwing-fold", "fold", { rule: "newest", fold: broken("fold") }],
		];
		for (const [kind, part, spec] of rules) {
			registerCarryRule(kind, spec);
			const session = SessionManager.inMemory();
			session.appendModelChange("anthropic/claude-sonnet-4-5");
			session.appendCustomEntry(kind, { n: 1 });
			const kept = session.appendMessage(user("kept", NOW));
			warn.mockClear();
			const id = session.appendCompaction("summary", undefined, kept, 10);
			const compaction = session.getEntry(id)!;
			expect(compaction.type).toBe("compaction");
			expect(Object.hasOwn(compaction, "resume")).toBe(false);
			const call = warn.mock.calls.find(([message]) => String(message).includes("without its resume record"));
			expect(call?.[0]).toContain(`"${kind}"`);
			expect(call?.[1]).toMatchObject({ rule: kind, part, error: expect.stringContaining(`${part} broke`) });
			// The session goes on: a later compaction is written too.
			const later = session.appendMessage(user("later", NOW + 1));
			expect(session.getEntry(session.appendCompaction("two", undefined, later, 10))?.type).toBe("compaction");
		}
	});

	it("carries the entry that holds the path's newest time where the clock went back, and none where it did not", () => {
		const card = "test.resume-record.card";
		/** An extension's reader dating `event`'s first card on `branch` by the newest message time up to it. */
		const cardTime = (branch: readonly SessionEntry[], event: string) => {
			let newest = Number.NEGATIVE_INFINITY;
			for (const entry of branch) {
				if (entry.type !== "message" && entry.type !== "custom_message") continue;
				newest = Math.max(newest, Date.parse(entry.timestamp));
				if (isCustom(card)(entry) && entry.type === "custom_message" && dataOf(entry).event === event)
					return newest;
			}
			return undefined;
		};
		const carriedIds = (record: ResumeRecord) => record.carried.map(item => item.entry.id);
		for (const clockGoesBack of [true, false]) {
			setSystemTime(new Date(NOW + HOUR));
			const session = SessionManager.inMemory();
			session.appendModelChange("anthropic/claude-sonnet-4-5");
			// A tool result, which no other selection carries, holds the newest time when the clock goes back after it.
			const high = session.appendMessage(toolResult("read", {}, NOW + HOUR));
			setSystemTime(new Date(clockGoesBack ? NOW - 30 * HOUR : NOW + 2 * HOUR));
			session.appendMessage(assistant("the reply", "anthropic", NOW));
			session.appendCustomMessageEntry(card, "a card", true, { event: "e1" });
			session.appendMessage(user("after the card", NOW));
			const kept = session.appendMessage(user("kept", NOW));
			const id = session.appendCompaction("summary", undefined, kept, 10);
			session.appendCustomMessageEntry(card, "the card again", true, { event: "e1" });
			setSystemTime();
			const view = resumedView(session, id);
			expect(cardTime(view.resumedPath, "e1")).toBe(cardTime(view.path, "e1"));
			expect(carriedIds(view.record).includes(high)).toBe(clockGoesBack);
		}
	});

	it("carries a stand-in for an entry that holds the newest time whose value a fold already holds", () => {
		const card = "test.resume-record.folded-card";
		registerCarryRule(card, {
			rule: "newest",
			fold: (kept, entry) =>
				({
					...entry,
					details: { seen: [...((kept && (dataOf(kept).seen as number[])) ?? []), dataOf(entry).n] },
				}) as SessionEntry,
		});
		setSystemTime(new Date(NOW + HOUR));
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		const first = session.appendCustomMessageEntry(card, "card one", true, { n: 1 });
		setSystemTime(new Date(NOW - 30 * HOUR));
		const second = session.appendCustomMessageEntry(card, "card two", true, { n: 2 });
		const kept = session.appendMessage(user("kept", NOW));
		const id = session.appendCompaction("summary", undefined, kept, 10);
		setSystemTime();
		const view = resumedView(session, id);
		const copies = view.record.carried.filter(item => item.entry.id === first || item.entry.id === second);
		expect(
			copies.map(item => [item.entry.id, item.entry.type === "custom_message" && item.entry.customType]),
		).toEqual([
			[first, RESUME_STAND_IN_CUSTOM_TYPE],
			[second, card],
		]);
		// The fold's reader reads each value once, and the newest time on the path is the first card's.
		const seen = (entries: readonly SessionEntry[]) =>
			entries
				.filter(isCustom(card))
				.flatMap(entry => (dataOf(entry).seen as number[] | undefined) ?? [dataOf(entry).n]);
		expect(seen(view.resumedEntries)).toEqual([1, 2]);
		const newestTime = (branch: readonly SessionEntry[]) =>
			Math.max(
				...branch.flatMap(entry =>
					entry.type === "message" || entry.type === "custom_message" ? [Date.parse(entry.timestamp)] : [],
				),
			);
		expect(newestTime(view.resumedPath)).toBe(newestTime(view.path));
		// A record built on this one keeps the stand-in and the fold as they are.
		const later = session.appendMessage(user("later", NOW));
		const next = resumedView(session, session.appendCompaction("two", undefined, later, 10)).record;
		expect(next.carried.filter(item => item.entry.id === first || item.entry.id === second)).toEqual(
			JSON.parse(JSON.stringify(copies)),
		);
	});

	it("reads a record only under the version its rule declared when it was built", () => {
		const kind = "test.resume-record.versioned";
		registerCarryRule(kind, "newest", { version: 1 });
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		session.appendCustomEntry(kind, { n: 1 });
		const id = session.appendCompaction("summary", undefined, session.appendMessage(user("kept", NOW)), 10);
		const compaction = session.getEntry(id) as CompactionEntry;
		expect(readResumeRecord(compaction, session.getSessionId())).toBeDefined();
		// The same rule declared again, with the same version: what its functions give is the same.
		registerCarryRule(kind, "newest", { version: 1 });
		expect(readResumeRecord(compaction, session.getSessionId())).toBeDefined();
		// The extension's helper changed, and it raised the version.
		registerCarryRule(kind, "newest", { version: 2 });
		expect(readResumeRecord(compaction, session.getSessionId())).toBeUndefined();
		expect(() => registerCarryRule(kind, "newest", { version: "" })).toThrow(TypeError);
	});

	it("carries a custom type by the rule an extension declares for it", async () => {
		const declared = "test.resume-record.declared";
		const undeclared = "test.resume-record.undeclared";
		await loadExtensionFromFactory(
			pi => {
				pi.registerCarryRule(declared, "newest-on-path");
			},
			process.cwd(),
			new EventBus(),
			new ExtensionRuntime(),
		);
		const session = SessionManager.inMemory();
		const root = session.appendMessage(user("root", NOW));
		const older = session.appendCustomEntry(declared, { n: 1 });
		const olderUndeclared = session.appendCustomEntry(undeclared, { n: 1 });
		const newer = session.appendCustomEntry(declared, { n: 2 });
		const newerUndeclared = session.appendCustomEntry(undeclared, { n: 2 });
		const tip = session.getLeafId()!;
		session.branch(root);
		const offPath = session.appendCustomEntry(declared, { n: 3 });
		const offPathUndeclared = session.appendCustomEntry(undeclared, { n: 3 });
		session.branch(tip);
		const kept = session.appendMessage(user("kept", NOW + 1));
		const id = session.appendCompaction("summary", undefined, kept, 10);
		const carried = (session.getEntry(id) as CompactionEntry).resume!.carried.map(c => c.entry.id);
		expect(carried).toContain(newer);
		expect(carried).not.toContain(older);
		expect(carried).not.toContain(offPath);
		expect(carried).toEqual(expect.arrayContaining([olderUndeclared, newerUndeclared, offPathUndeclared]));

		expect(() => registerCarryRule("model-cooldown", "none")).toThrow("core entry type");
		expect(() => registerCarryRule(declared, "sometimes" as never)).toThrow("is not one of");
	});
});

/** Writes `session` whole, and as the record of `compactionId` plus the entries from its cut on, under `root`. */
async function writeOpenedFiles(root: string, session: SessionManager, compactionId: string) {
	const view = resumedView(session, compactionId);
	const lines = (entries: readonly object[]) =>
		[session.getHeader(), ...entries].map(entry => `${JSON.stringify(entry)}\n`).join("");
	// The copies on the path link up as a resume links them, and the cut entry hangs from the newest of them.
	const carried: SessionEntry[] = [];
	let lastOnPath: string | null = null;
	for (const item of view.record.carried) {
		carried.push(item.onPath ? { ...item.entry, parentId: lastOnPath } : item.entry);
		if (item.onPath) lastOnPath = item.entry.id;
	}
	const cutId = view.path[view.pathCut]!.id;
	const tail = view.entries
		.slice(view.fileCut)
		.map(entry => (entry.id === cutId ? { ...entry, parentId: lastOnPath } : entry));
	const full = path.join(root, "full", "session.jsonl");
	const partial = path.join(root, "partial", "session.jsonl");
	await Bun.write(full, lines(view.entries));
	await Bun.write(partial, lines([...carried, ...tail]));
	return { full, partial, view };
}

/** Runs `resume-record-open-probe.ts` on `file` in a process of its own, with no session store or home of this one. */
async function openProbe(file: string): Promise<Record<string, unknown>> {
	const home = path.join(path.dirname(file), "home");
	const extensions = process.env.OMP_TEST_RESUME_EXTENSIONS;
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "resume-record-open-probe.ts"), file], {
		cwd: path.join(import.meta.dir, "../../../.."),
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			TMPDIR: path.dirname(file),
			PI_CODING_AGENT_DIR: path.join(home, "agent"),
			...(extensions && { OMP_TEST_RESUME_EXTENSIONS: extensions }),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
}

describe("the readers a resume runs at open, and extensions' session_start hooks", () => {
	it("give the record plus the entries from the cut on what they give the whole session", async () => {
		using dir = TempDir.createSync("@omp-resume-record-open-");
		const { session, c3 } = await generatedSession();
		appendEveryKind(session, 7);
		const { full, partial, view } = await writeOpenedFiles(dir.path(), session, c3);
		const whole = await openProbe(full);
		const resumed = await openProbe(partial);

		// What the next member seeds from the record: the totals, and the last use of a pin made before the cut.
		const record = view.record;
		const tailPins = new Set(
			view.path.slice(view.pathCut).flatMap(entry => (entry.type === "credential_pin" ? [entry.provider] : [])),
		);
		const pins = resumed.credentialPins as [string, { hash: string; lastUsedAt: number }][];
		resumed.credentialPins = pins.map(([provider, pin]) => [
			provider,
			tailPins.has(provider)
				? pin
				: { ...pin, lastUsedAt: Math.max(pin.lastUsedAt, record.pinLastUsedAt[provider]!) },
		]);
		// The copies count in the record's totals, not again in the entries the resume holds.
		const usage = resumed.usage as Record<string, number>;
		const copies = usageOf(record.carried.map(item => item.entry));
		for (const key of Object.keys(usage) as (keyof typeof copies)[]) {
			usage[key] = usage[key]! - copies[key] + record.usage[key];
		}

		expect(resumed).toEqual(whole);
		if (process.env.OMP_TEST_RESUME_EXTENSIONS) {
			expect(whole.trace).toContainEqual(expect.objectContaining({ loadErrors: [] }));
			console.log(`session_start hooks traced: ${JSON.stringify(whole.trace).slice(0, 600)}`);
		}
	}, 120_000);
});
