import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Model, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { isSettingsInitialized, resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { MEMORY_FIRST_APPEND } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { toCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { type CarryRuleSpec, carryOf, registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	buildResumeRecord,
	IdSetWriter,
	RESUME_ID_SET_STORED_MAX_BYTES,
	RESUME_RECORD_MAX_BYTES,
	readResumeIdSet,
	readResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import {
	buildSessionContext,
	getReadableCompactionEntry,
	modelContextReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	RESUME_RECORD_VERSION,
	type ResumeRecord,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createTodoHudStateData, getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { readFromRecord, resumedReaderDifferences } from "./reducer-readers";
import { fallbackRestoreView } from "./fixture-reducers";
import {
	CARD_TIMES_REDUCER,
	CARD_TYPE,
	FALLBACK_REDUCER,
	FOLDED_CARD_REDUCER,
	FOLDED_CARD_TYPE,
} from "./resume-record-reducers";

const HOUR = 60 * 60 * 1000;
const NOW = Date.now();
afterEach(() => {
	if (isSettingsInitialized()) resetSettingsForTest();
});
/**
 * A context-rollover compaction is written while `compaction.experimentalContextManagement` is on; a record keeps the
 * request its context recovers whole only then (`core.model-context`), so the sessions that write one run under it.
 */
const ROLLOVER_SETTINGS = { inMemory: true, overrides: { "compaction.experimentalContextManagement": true } };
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
	// An append-only prompt record of the same digest, ignored by resident and range-based stored-prompt readers.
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
		pathCut,
		fileCut,
		/** The record's copies on the path, then the path from the cut on: what the extensions' rule kinds read. */
		resumedPath: [...carriedOnPath.map(carried => carried.entry), ...path.slice(pathCut)],
		/** The entries a resume holds: the record's copies, then every entry from the cut on. */
		resumedEntries: [...record.carried.map(carried => carried.entry), ...entries.slice(fileCut)],
	};
}

function usageOf(entries: readonly SessionEntry[]) {
	const index = new SessionEntryIndex();
	for (const entry of entries) index.insert(entry);
	return index.usageSnapshot();
}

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
	const { entries, path, record, pathCut, fileCut, resumedEntries } = view;
	const scope = entries.slice(0, fileCut);
	const pathScope = path.slice(0, pathCut);

	// The count and the id set: the scope's.
	expect(record.version).toBe(RESUME_RECORD_VERSION);
	expect(record.entryCount).toBe(scope.length);
	expect(record.sessionId).toBe(session.getSessionId());
	const holdsId = readResumeIdSet(record.ids!);
	expect(scope.every(entry => holdsId(entry.id))).toBe(true);
	expect(record.ids!.count).toBe(scope.length);

	// Copies: verbatim, marked on the path or not, each chosen by an extension's carry rule; no core kind is copied.
	const pathIds = new Set(ids(pathScope));
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	for (const carried of record.carried) {
		const entry = byId.get(carried.entry.id)!;
		expect(entries.indexOf(entry)).toBeLessThan(fileCut);
		expect(carried.entry).toEqual(JSON.parse(JSON.stringify(entry)));
		expect(carried.onPath).toBe(pathIds.has(entry.id));
		expect(carryOf(entry).rule).not.toBe("none");
	}
	expect(ids(record.carried.map(carried => carried.entry))).toEqual(
		ids(scope).filter(id => record.carried.some(carried => carried.entry.id === id)),
	);

	// Each core reader at open, from its reducer read from the record plus the entries from the cut on: the full
	// read's answer, or the typed error where the read reaches past what the record retains (the read then reads every
	// entry). The recall texts the comparison asks of every scope include ones this session never recorded, which a
	// bounded recall state cannot tell from texts it dropped; and a scope with no position (one the session never
	// wrote) has its first append's tool results back to the session's start, which no bounded state keeps.
	const { differences, fenced } = resumedReaderDifferences(session, compactionId);
	expect(differences).toEqual([]);
	expect(
		fenced.filter(line => !line.includes("a recall text from before the cut") && !line.includes(MEMORY_FIRST_APPEND)),
	).toEqual([]);
	// The extensions' readers: the fallback restore walk from its reducer, the rule kinds from the copies.
	expect(readFromRecord(session, compactionId, FALLBACK_REDUCER, undefined)).toEqual(fallbackRestoreView(path));
	const anywhere = [EXT_TYPE, NOTE_TYPE, UNRULED_TYPE];
	for (const customType of anywhere) {
		expect(ids(resumedEntries.filter(isCustom(customType)))).toEqual(ids(entries.filter(isCustom(customType))));
	}
	return record;
}

/**
 * A session with every entry kind, a side branch, a late usage record off the
 * path, and three compactions: two on the main line, one on a branch that
 * leaves the second. Every record is checked as it is written. Unless `patchBeforeCut` is false, a patch between the
 * first two compactions changes an entry before the first cut, so the second record must be built anew.
 */
async function generatedSession(options?: { patchBeforeCut?: boolean }) {
	await Settings.init(ROLLOVER_SETTINGS);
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
	// A patch of an entry before the first cut: the next record folds every entry anew, and carries the copy patched.
	if (options?.patchBeforeCut !== false) {
		await session.patchEntries([{ entryId: third.note, entry: { content: "note 3, shortened" } }]);
	}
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
	const c2 = session.appendCompaction("summary two", undefined, keptSecond, 1000);
	const r2 = expectResumeMatchesFullRead(session, c2);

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
	const r3 = expectResumeMatchesFullRead(session, c3);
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

		// The copies follow the carry rules: no core kind is copied, its readers read their reducers' states.
		const kinds = (record: ResumeRecord) => record.carried.map(carried => carryOf(carried.entry).kind);
		for (const record of [r1, r2, r3]) {
			expect(kinds(record)).not.toContain("label");
			expect(kinds(record)).not.toContain("model_usage");
			expect(kinds(record)).not.toContain("model_change");
			expect(kinds(record)).not.toContain("thinking_level_change");
			expect(
				record.carried.some(c => isCustom("model-cooldown")(c.entry) && Number(dataOf(c.entry).untilMs) < NOW),
			).toBe(false);
		}
		// The model roles the context reads from before the cut, and the request a context-rollover compaction's
		// context takes from before its cut, come from the model context reducer's state in the record.
		const context = readFromRecord(session, c3, modelContextReducer, undefined);
		expect(Object.keys(context.models)).toContain("smol");
		expect(
			context.messages.some(message => message.role === "user" && message.content === "the rollover request"),
		).toBe(true);
		const sizes = [r1, r2, r3].map(record => Buffer.byteLength(JSON.stringify(record), "utf8"));
		for (const size of sizes) expect(size).toBeLessThan(RESUME_RECORD_MAX_BYTES);
		console.log(`resume record sizes (bytes): ${sizes.join(", ")}`);
	});

	it("keeps resume ids and full model context through repeated hidden continuations and branches", async () => {
		const { session } = await generatedSession({ patchBeforeCut: false });
		const customType = "session-stop-continuation";
		const body = "hidden context ".repeat(160);
		const compact = (round: number) => {
			// Across the three cuts these bodies alone exceed the record cap if copied as extension state.
			for (let index = 0; index < 48; index++) {
				session.appendCustomMessageEntry(customType, `${round}/${index}: ${body}`, false, undefined, "agent");
			}
			const content = `retained continuation ${round}`;
			const kept = session.appendCustomMessageEntry(customType, content, false, undefined, "agent");
			session.appendMessage(assistant(`continued answer ${round}`, "anthropic", NOW + 10_000 + round));
			const id = session.appendCompaction(`continuation summary ${round}`, undefined, kept, 1000);
			return { id, content };
		};

		const first = compact(1);
		const second = compact(2);
		session.branch(first.id);
		const third = compact(3);

		// The branch's record composes from the first, including the second's off-path entries in file scope.
		for (const { id, content } of [third, second, first]) {
			session.branch(id);
			const record = expectResumeMatchesFullRead(session, id);
			expect(Buffer.byteLength(JSON.stringify(record), "utf8")).toBeLessThan(RESUME_RECORD_MAX_BYTES);
			expect(record.carried.some(item => isCustom(customType)(item.entry))).toBe(false);
			const context = readFromRecord(session, id, modelContextReducer, undefined);
			expect(context).toEqual(buildSessionContext(session.getEntries(), session.getLeafId()));
			expect(
				context.messages.filter(message => message.role === "custom" && message.customType === customType),
			).toEqual([expect.objectContaining({ content, display: false, attribution: "agent" })]);
		}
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

	it("carries a context-rollover compaction's request from before the previous record's cut", async () => {
		await Settings.init(ROLLOVER_SETTINGS);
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
		expectResumeMatchesFullRead(session, c2);
		const context = readFromRecord(session, c2, modelContextReducer, undefined);
		const requestEntry = session.getEntry(request);
		if (requestEntry?.type !== "message") throw new Error("the request is a message");
		expect(context.messages).toContainEqual(requestEntry.message);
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
			expect(readFromRecord(session, compactionId, modelContextReducer, { model })).toEqual(full);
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
			`50,000 entries: record ${recordBytes} bytes, id set ${idBytes} bytes, ` +
				`false positives ${falsePositives} of ${probes} random 8-hex ids (${(rate * 100).toFixed(2)}%)`,
		);
		console.log(
			"50,000-entry reducer state bytes:",
			JSON.stringify(
				Object.fromEntries(
					Object.entries(record.reducers.states).map(([id, state]) => [id, Buffer.byteLength(state, "utf8")]),
				),
			),
		);
		// 100,000 of 262,144 bits set twice over: (1 - e^(-100000/131072))^2 is about 10%.
		expect(rate).toBeLessThan(0.11);
		expect(recordBytes).toBeLessThan(RESUME_RECORD_MAX_BYTES / 2);
	});

	it("keeps its id set at 140,000 entries, and one built on it holds the bits a build from every entry holds", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		for (let index = 1; index < 140_000; index++) session.appendMessage(user(`m${index}`, NOW + index));
		const kept = session.appendMessage(user("kept", NOW + 140_000));
		const first = session.getEntry(session.appendCompaction("one", undefined, kept, 10)) as CompactionEntry;
		const record = readResumeRecord(first, session.getSessionId())!;
		expect(record.entryCount).toBe(140_000);
		const holdsId = readResumeIdSet(record.ids!);
		const scope = session.getEntries().slice(0, 140_000);
		expect(scope.every(entry => holdsId(entry.id))).toBe(true);
		const recordBytes = Buffer.byteLength(JSON.stringify(record), "utf8");
		const idSetBytes = Buffer.byteLength(JSON.stringify(record.ids), "utf8");
		console.log(`140,000 entries: record ${recordBytes} bytes with its id set of ${idSetBytes} bytes`);
		expect(idSetBytes).toBeLessThanOrEqual(RESUME_ID_SET_STORED_MAX_BYTES);
		expect(recordBytes).toBeLessThanOrEqual(RESUME_RECORD_MAX_BYTES);

		for (let index = 1; index <= 1000; index++) session.appendMessage(user(`n${index}`, NOW + 140_000 + index));
		const keptAgain = session.appendMessage(user("kept again", NOW + 141_001));
		const second = session.getEntry(session.appendCompaction("two", undefined, keptAgain, 10)) as CompactionEntry;
		const again = readResumeRecord(second, session.getSessionId())!;
		expect(again.entryCount).toBe(141_002);
		const everyEntry = new IdSetWriter();
		for (const entry of session.getEntries().slice(0, again.entryCount)) everyEntry.add(entry.id);
		expect(again.ids).toEqual(everyEntry.finish());
	});

	it("gives a record built on one written without its id set every id before its cut", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		for (let index = 1; index < 100; index++) session.appendMessage(user(`m${index}`, NOW + index));
		const kept = session.appendMessage(user("kept", NOW + 100));
		const first = session.getEntry(session.appendCompaction("one", undefined, kept, 10)) as CompactionEntry;
		// As a record past its cap is written.
		delete first.resume!.ids;
		const keptAgain = session.appendMessage(user("kept again", NOW + 101));
		const second = session.getEntry(session.appendCompaction("two", undefined, keptAgain, 10)) as CompactionEntry;
		const record = readResumeRecord(second, session.getSessionId())!;
		expect(record.entryCount).toBe(102);
		const everyEntry = new IdSetWriter();
		for (const entry of session.getEntries().slice(0, record.entryCount)) everyEntry.add(entry.id);
		expect(record.ids).toEqual(everyEntry.finish());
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
		// As a fork an older build copied would hold it: another session's record, with a copy only it holds.
		const copied = first.resume!;
		copied.sessionId = "another-session";
		const timestamp = new Date(NOW).toISOString();
		const marker: SessionEntry = { type: "custom", customType: EXT_TYPE, id: "fork0001", parentId: null, timestamp };
		copied.carried = [...copied.carried, { entry: marker, onPath: false }];
		first.resume = copied;
		const second = session.getEntry(
			session.appendCompaction("two", undefined, session.appendMessage(user("kept two", NOW + 2)), 10),
		) as CompactionEntry;
		expect(second.resume!.carried.map(item => item.entry.id)).not.toContain("fork0001");
		const before = session.getEntries().slice(0, second.resume!.entryCount);
		expect((decodeReducerState(second.resume!.reducers, usageReducer.id) as { totals: unknown }).totals).toEqual(
			usageOf(before),
		);
	});

	it("builds again past a size mark of another session or another host carry list, cap or record version", () => {
		for (const [change, builds] of [
			["none", false],
			["another session, as a fork's copy holds it", true],
			["another host carry list, cap or record version", true],
		] as const) {
			const session = SessionManager.inMemory();
			// An unruled entry is copied wherever it lies, so every record of this session passes the cap.
			session.appendCustomEntry("test.resume-record.large", { text: "x".repeat(300 * 1024) });
			const first = session.getEntry(
				session.appendCompaction("one", undefined, session.appendMessage(user("kept", NOW)), 10),
			) as CompactionEntry;
			const mark = first.resumeLeftOut!;
			expect(mark.compactionId).toBe(first.id);
			if (change === "another session, as a fork's copy holds it") {
				first.resumeLeftOut = { ...mark, sessionId: "another-session" };
			}
			if (change === "another host carry list, cap or record version") {
				first.resumeLeftOut = { ...mark, host: "the digest of an older build" };
			}
			const second = session.getEntry(
				session.appendCompaction("two", undefined, session.appendMessage(user("kept two", NOW + 1)), 10),
			) as CompactionEntry;
			// A build that runs passes the cap again and marks the compaction as its own; a skipped one copies the mark.
			expect({ change, builtAgain: second.resumeLeftOut?.compactionId === second.id }).toEqual({
				change,
				builtAgain: builds,
			});
		}
	});

	it("refuses a record with a negative count, an id set of another size or count, a build time or a state it cannot read, or a copy that is no entry", () => {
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
		expect(changed(record => (record.entryCount = 0.5))).toBeUndefined();
		expect(changed(record => (record.ids = new IdSetWriter().finish()))).toBeUndefined();
		expect(changed(record => (record.ids!.count += 1))).toBeUndefined();
		expect(changed(record => (record.ids!.bits = ""))).toBeUndefined();
		expect(changed(record => (record.ids!.bits = record.ids!.bits.slice(0, -8)))).toBeUndefined();
		expect(
			changed(record => (record.ids!.bits = Bun.zstdCompressSync(new Uint8Array(1024)).toString("base64"))),
		).toBeUndefined();
		expect(changed(record => (record.builtAt = Number.NaN))).toBeUndefined();
		expect(changed(record => (record.reducers.states[usageReducer.id] = "AAAA"))).toBeUndefined();
		expect(changed(record => delete record.reducers.states[usageReducer.id])).toBeUndefined();
		const noEntry = changed(record => {
			record.carried = [{ entry: { id: 1 } as unknown as SessionEntry, onPath: true }];
		});
		expect(noEntry).toBeUndefined();
		// A record without its id set (one past its cap) is read: the older entries load before an id is minted.
		expect(changed(record => delete record.ids)).toBeDefined();
	});

	// If this regresses, a record an earlier build wrote without its store mask rule identity, whose states hold the
	// values as that build's mask wrote them, is read at open and before extensions bind instead of the stored lines.
	it("refuses a record whose store mask rule identity is missing or malformed, before and after extensions bind", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(user("older", NOW));
		const compaction = session.getEntry(
			session.appendCompaction("one", undefined, session.appendMessage(user("kept", NOW + 1)), 10),
		) as CompactionEntry;
		const sessionId = session.getSessionId();
		expect(compaction.resume!.storeMaskRules).toBe("off");
		const read = (change: (record: ResumeRecord) => void) => {
			const record = structuredClone(compaction.resume!);
			change(record);
			const changed = { ...compaction, resume: record };
			return {
				deferred: readResumeRecord(changed, sessionId, { deferDeclarations: true }) !== undefined,
				strict: readResumeRecord(changed, sessionId) !== undefined,
			};
		};
		const refused = { deferred: false, strict: false };
		expect(read(record => Reflect.deleteProperty(record, "storeMaskRules"))).toEqual(refused);
		expect(read(record => (record.storeMaskRules = `on:${"A".repeat(64)}`))).toEqual(refused);
		expect(read(record => (record.storeMaskRules = `on:${"a".repeat(63)}`))).toEqual(refused);
		expect(read(record => (record.storeMaskRules = `on:${"a".repeat(65)}`))).toEqual(refused);
		expect(read(record => (record.storeMaskRules = [`on:${"a".repeat(64)}`] as never))).toEqual(refused);
		// Built with masking off, or on under a regex rule set: both read before and after extensions bind.
		const admitted = { deferred: true, strict: true };
		expect(read(() => {})).toEqual(admitted);
		expect(read(record => (record.storeMaskRules = `on:${"0123456789abcdef".repeat(4)}`))).toEqual(admitted);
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

	it.each([false, true])(
		"builds the full record and composes only from usable prior state (patch before cut: %s)",
		async patchBeforeCut => {
			const { session, c1, c2 } = await generatedSession({ patchBeforeCut });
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
				now: compaction.resume!.builtAt,
			});
			expect(anew).toEqual(compaction.resume);
			const firstRecord = (session.getEntry(c1) as CompactionEntry).resume!;
			const between = held.slice(
				held.findIndex(entry => entry.id === firstRecord.cutEntryId),
				held.indexOf(compaction),
			);
			const betweenIds = new Set(between.map(entry => entry.id));
			const fromPreviousTail = () =>
				buildResumeRecord({
					sessionId: session.getSessionId(),
					entries: between,
					path: session.getBranch(compaction.parentId!).filter(entry => betweenIds.has(entry.id)),
					compaction,
					copy: structuredClone,
					now: compaction.resume!.builtAt,
					holdsEveryEntry: false,
				});
			if (patchBeforeCut) expect(fromPreviousTail).toThrow(SessionHistoryNotLoadedError);
			else expect(fromPreviousTail()).toEqual(anew);
		},
	);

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
		const rules: [string, "accepts" | "key", CarryRuleSpec][] = [
			["test.resume-record.throwing-accepts", "accepts", { rule: "newest", accepts: broken("accepts") }],
			["test.resume-record.throwing-key", "key", { rule: "newest", key: broken("key") }],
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

	it("gives an extension's card-time reader, through its reducer, a full read's answer where the clock went back, and copies no core entry", () => {
		const card = CARD_TYPE;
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
		const cardTimes = CARD_TIMES_REDUCER;
		for (const clockGoesBack of [true, false]) {
			setSystemTime(new Date(NOW + HOUR));
			const session = SessionManager.inMemory();
			session.appendModelChange("anthropic/claude-sonnet-4-5");
			// A tool result holds the newest time when the clock goes back after it.
			const high = session.appendMessage(toolResult("read", {}, NOW + HOUR));
			setSystemTime(new Date(clockGoesBack ? NOW - 30 * HOUR : NOW + 2 * HOUR));
			session.appendMessage(assistant("the reply", "anthropic", NOW));
			session.appendCustomMessageEntry(card, "a card", true, { event: "e1" });
			session.appendMessage(user("after the card", NOW));
			const kept = session.appendMessage(user("kept", NOW));
			const id = session.appendCompaction("summary", undefined, kept, 10);
			session.appendCustomMessageEntry(card, "the card again", true, { event: "e1" });
			session.appendCustomMessageEntry(card, "a later card", true, { event: "e2" });
			setSystemTime();
			const view = resumedView(session, id);
			for (const event of ["e1", "e2"]) {
				// Read at a time after the record's build, which the session's clock put two hours ahead.
				expect(readFromRecord(session, id, cardTimes, event, NOW + 3 * HOUR)).toBe(cardTime(view.path, event));
			}
			expect(view.record.carried.some(item => item.entry.id === high)).toBe(false);
		}
	});

	it("copies none of the results, notices and reminders the host writes into the conversation before its cut", () => {
		const hostTypes = ["async-result", "irc:incoming", "advisor", "ttsr-injection", "goal-continuation"];
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		for (const customType of hostTypes) {
			session.appendCustomMessageEntry(customType, `${customType} body`, true, { job: customType });
			session.appendCustomEntry(customType, { job: customType });
		}
		session.appendMessage(user("after them", NOW));
		const kept = session.appendMessage(user("kept", NOW));
		const id = session.appendCompaction("summary", undefined, kept, 10);
		const record = (session.getEntry(id) as CompactionEntry).resume!;
		expect(record).toBeDefined();
		expect(
			record.carried.map(item => `${item.entry.type}:${(item.entry as { customType?: string }).customType}`),
		).toEqual([]);
	});

	it("gives an extension's fold over its cards, through its reducer, a full read's answer, and a record built on it the same", () => {
		const card = FOLDED_CARD_TYPE;
		registerCarryRule(card, "none");
		/** The extension's readers: each card's value once, in order, and the newest message time on the path. */
		const seen = (entries: readonly SessionEntry[]) => entries.filter(isCustom(card)).map(entry => dataOf(entry).n);
		const newestTime = (branch: readonly SessionEntry[]) =>
			Math.max(
				...branch.flatMap(entry =>
					entry.type === "message" || entry.type === "custom_message" ? [Date.parse(entry.timestamp)] : [],
				),
			);
		const folded = FOLDED_CARD_REDUCER;
		setSystemTime(new Date(NOW + HOUR));
		const session = SessionManager.inMemory();
		session.appendModelChange("anthropic/claude-sonnet-4-5");
		session.appendCustomMessageEntry(card, "card one", true, { n: 1 });
		setSystemTime(new Date(NOW - 30 * HOUR));
		session.appendCustomMessageEntry(card, "card two", true, { n: 2 });
		const kept = session.appendMessage(user("kept", NOW));
		const id = session.appendCompaction("summary", undefined, kept, 10);
		setSystemTime();
		const full = () => ({ seen: seen(session.getEntries()), newest: newestTime(session.getBranch()) });
		expect(full()).toEqual({ seen: [1, 2], newest: NOW + HOUR });
		expect(readFromRecord(session, id, folded, undefined)).toEqual(full());
		expect(resumedView(session, id).record.carried.some(item => isCustom(card)(item.entry))).toBe(false);
		// A record built on this one gives the same answer.
		const later = session.appendMessage(user("later", NOW));
		const next = session.appendCompaction("two", undefined, later, 10);
		expect(readFromRecord(session, next, folded, undefined)).toEqual(full());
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
	return { full, partial };
}

/**
 * Runs `resume-record-open-probe.ts` on `file` in a process of its own, with no session store or home of this one,
 * under the setting {@link generatedSession}'s context-rollover compaction is written with.
 */
async function openProbe(
	file: string,
	prepare?: { partial: string; compactionId: string },
): Promise<Record<string, unknown>> {
	const home = path.join(path.dirname(file), "home");
	const extensions = process.env.OMP_TEST_RESUME_EXTENSIONS;
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "resume-record-open-probe.ts"),
			file,
			...(prepare ? ["--prepare", prepare.partial, prepare.compactionId] : []),
		],
		{
			cwd: path.join(import.meta.dir, "../../../.."),
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				TMPDIR: path.dirname(file),
				PI_CODING_AGENT_DIR: path.join(home, "agent"),
				...(extensions && { OMP_TEST_RESUME_EXTENSIONS: extensions }),
				OMP_TEST_EXPERIMENTAL_CONTEXT_MANAGEMENT: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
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
		const { full, partial } = await writeOpenedFiles(dir.path(), session, c3);
		const prepared = await openProbe(full, { partial, compactionId: c3 });
		const whole = await openProbe(full);
		const resumed = await openProbe(partial);

		// The preparer and readers run in isolated processes with only the fixture's registrations.
		const child = resumed.reducers as {
			digest: string;
			identities: unknown[];
			storeMasksNothing: boolean;
			recordBase: string;
		};
		if (!Array.isArray(prepared.identities)) throw new Error("The isolated preparer returned no reducer identities");
		expect(child.identities).toEqual(prepared.identities);
		expect(child.digest).toBe(prepared.digest as string);
		expect(child.storeMasksNothing).toBe(true);
		expect(child.recordBase).toBe(prepared.cutEntryId as string);
		const { reducers: fullReducers, ...fullAnswers } = whole;
		const { reducers: _resumedReducers, ...resumedAnswers } = resumed;
		expect(fullReducers).toMatchObject({ recordBase: null });
		// Compare reducer-backed answers with a full open that has no records to consume.
		expect(resumedAnswers).toEqual(fullAnswers);
		if (process.env.OMP_TEST_RESUME_EXTENSIONS) {
			expect(whole.trace).toContainEqual(expect.objectContaining({ loadErrors: [] }));
			console.log(`session_start hooks traced: ${JSON.stringify(whole.trace).slice(0, 600)}`);
		}
	}, 120_000);
});
