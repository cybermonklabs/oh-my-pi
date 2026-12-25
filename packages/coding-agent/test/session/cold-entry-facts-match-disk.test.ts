/**
 * Contract: every fact a live session keeps in memory for a cold entry (one whose body the cold-entry store holds)
 * answers as a fresh reading of the session file answers; every registered reducer folded over the entries the
 * session holds equals the same reducer folded over that reading; and the resume record a compaction holds and
 * writes equals one built from that reading, each entry as its stored line holds it.
 *
 * Sessions are generated from seeds. An earlier process writes the start of each: lines written directly (turns,
 * tool start markers with and without their own start time, images as blob references, a side branch, a compaction
 * without a resume record) and appends made through a SessionManager (text that persistence truncates, MCP
 * structured content that it strips, secrets that store masking replaces, a compaction with a record). The live
 * process opens the file with its cold store on and runs seeded steps through the real API: turns, direct and
 * command-transport (bash) checkpoints, rewinds, recall and extension custom messages, mode changes, stored system
 * prompts, compactions, branches, a reopen of the file, and in-place edits of the entries it holds (`updateEntryBody`,
 * `patchEntries`, and writes to the fields a caller reaches through `getEntries`, made through `updateEntryBody`; each
 * persisted as its API says). A write the session is not told of is outside what the marks answer for, which one case
 * pins. After every step the file is copied and read again with no cold store, through the same loader, so the
 * stored line's truncation, stripping, masking and blob references apply.
 *
 * The facts come from the code's registries, so one added later is compared without editing this file: the marks
 * from `COLD_ENTRY_MARKS`, which a cold conversion sets and a hydration clears, each with the readers that answer from
 * it in {@link MARK_READERS}; the reducers from the reducer registry, which `foldSessionReducers` folds whole. A
 * registry mark with no readers listed fails, and so does any hidden slot on a live cold entry that is neither a mark
 * the table lists nor one of {@link NOT_FACTS}. The table is keyed by each symbol's description, so it compiles where
 * a mark does not exist yet.
 *
 * A session holds the real values of what it writes, and its line can hold less: an entry written or edited in this
 * process with text past the line's string bound, MCP structured content or a masked secret differs from its line by
 * design. Such an entry's marks are still compared with the disk, since a mark must keep nothing its line does not;
 * the reducer fold over the held entries reads that one entry as stored.
 *
 * A mismatch names the seed, the step, the entry and both answers; `bun test <this file> -t "seed <n>$"` runs that
 * seed again.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	AssistantMessage,
	ImageContent,
	TextContent,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import {
	MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
	MEMORY_RECALL_ENTRY_TYPE,
	MEMORY_RECALL_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import {
	checkpointStartedAtFromEntry,
	isSuccessfulCheckpointEntry,
} from "@oh-my-pi/pi-coding-agent/session/checkpoint-entries";
import { copyColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	approvedPlanFileOf,
	COLD_ENTRY_MARKS,
	COLD_LIVE_VOICE_SCOPE,
	COLD_OPENS_USER_TURN,
	coldJournaledPrompt,
	coldLiveVoiceScopeMark,
	customMessageOpensUserTurn,
	isEvalActivityEntry,
} from "@oh-my-pi/pi-coding-agent/session/cold-message";
import {
	type EntryPatch,
	isEntryPatchRecord,
	maskEntryPatchRecord,
} from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import {
	collectPendingToolCalls,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	toolExecutionStartTimes,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	LIVE_DELEGATION_MESSAGE_TYPE,
	LIVE_ENDED_MESSAGE_TYPE,
	REWIND_REPORT_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { branchFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { buildResumeRecordCandidate, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { customMessageLiveVoiceScope, isRolloverRequestEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type ResumeRecord,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { maskSessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entry-mask";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { persistedEntryText } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import {
	decodeReducerState,
	foldSessionReducers,
	sessionReducerIdentities,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { journaledPromptDigestOf, storedPromptSummaryOf } from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { getBlobsDir, isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";

/** A reader that answers from a mark while its entry is cold, and from the entry's body otherwise. */
interface MarkReader {
	readonly name: string;
	readonly read: (entry: SessionEntry) => unknown;
}

/** The readers of a start marker's mark, whose facts lie in three slots of the entry. */
const TOOL_START_READERS: readonly MarkReader[] = [
	{ name: "toolExecutionStartTimes", read: entry => toolExecutionStartTimes([entry]) },
	{ name: "collectPendingToolCalls", read: entry => collectPendingToolCalls([entry]) },
];

/**
 * Each mark a cold entry can keep, by its symbol's description, with every reader that answers from it. A reader the
 * code keeps private is written here as the code writes it.
 */
const MARK_READERS: Readonly<Record<string, readonly MarkReader[]>> = {
	"omp.coldRolloverRequest": [{ name: "isRolloverRequestEntry", read: isRolloverRequestEntry }],
	"omp.coldLiveVoiceScope": [
		{
			// entryLiveVoiceScopeChange in session-context.ts.
			name: "the live voice scope change of a custom message",
			read: entry =>
				entry.type === "custom_message"
					? (coldLiveVoiceScopeMark(entry) ?? customMessageLiveVoiceScope(entry))
					: undefined,
		},
	],
	"omp.coldApprovedPlanFile": [
		{
			name: "approvedPlanFileOf",
			read: entry => (entry.type === "mode_change" ? approvedPlanFileOf(entry) : undefined),
		},
	],
	"omp.coldEvalCall": [
		{
			name: "isEvalActivityEntry",
			read: entry => (entry.type === "message" ? isEvalActivityEntry(entry) : undefined),
		},
	],
	"omp.coldToolCalls": [{ name: "collectPendingToolCalls", read: entry => collectPendingToolCalls([entry]) }],
	"omp.coldCheckpointTool": [
		{ name: "isSuccessfulCheckpointEntry", read: isSuccessfulCheckpointEntry },
		{ name: "checkpointStartedAtFromEntry", read: checkpointStartedAtFromEntry },
	],
	"omp.coldToolStart": TOOL_START_READERS,
	"omp.coldToolStartName": TOOL_START_READERS,
	"omp.coldToolStartDetail": TOOL_START_READERS,
	"omp.coldStoredPromptSummary": [{ name: "storedPromptSummaryOf", read: storedPromptSummaryOf }],
	"omp.coldJournaledPrompt": [
		{ name: "journaledPromptDigestOf", read: journaledPromptDigestOf },
		{
			// promptRecord in append-only-system-prompt.ts.
			name: "whether a system-prompt record is journal-only",
			read: entry =>
				entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE
					? (coldJournaledPrompt(entry)?.journalOnly ?? (isRecord(entry.data) && entry.data.journalOnly === true))
					: undefined,
		},
		{
			// The system-prompt case of branchFactsReducer's step in open-facts.ts.
			name: "the reasoning boundary the branch facts take from a system-prompt record",
			read: entry => {
				const state = branchFactsReducer.init();
				branchFactsReducer.step(state, entry, { onPath: true });
				return state.responsesReasoningBoundaries;
			},
		},
	],
	"omp.coldOpensUserTurn": [{ name: "customMessageOpensUserTurn", read: customMessageOpensUserTurn }],
};

/**
 * Hidden slots that hold no fact of the body: where a cold entry's record lies, which entry a cold message belongs to,
 * the function that records a cold entry's dropped marks again, and the version a message's token estimate is cached
 * under, which a change of its content bumps.
 */
const NOT_FACTS: Readonly<Record<string, true>> = {
	"omp.coldStore": true,
	"omp.coldOffset": true,
	"omp.coldLength": true,
	"omp.coldMessage": true,
	"omp.coldFormer": true,
	"omp.coldOwner": true,
	"omp.coldMarksAgain": true,
	"omp.messageEstimateVersion": true,
};

const SEEDS = Array.from({ length: 60 }, (_, index) => index + 1);
const SEED_TIMEOUT_MS = 60_000;
/** Mismatches kept per seed; each fact is reported once per entry. */
const MISMATCHES_KEPT = 40;

/** Longer than any value a cold entry keeps in memory. */
const BODY = "b".repeat(2048);
/** Past the 500,000 UTF-16 units a session line keeps of one string. */
const OVERSIZED = "o".repeat(520_000);
const SECRET = "zq9-synthetic-service-4821";
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

const TOOL_KINDS = ["bash", "read", "eval", "checkpoint", "bash-checkpoint", "mcp"] as const;
type ToolKind = (typeof TOOL_KINDS)[number] | "rewind";
const CUSTOM_MESSAGE_TYPES = ["irc:incoming", "fixture-note", LIVE_DELEGATION_MESSAGE_TYPE, LIVE_ENDED_MESSAGE_TYPE];
const RESULT_TOOL_NAMES = ["checkpoint", "rewind", "bash", "read"];

const STEP_WEIGHTS = {
	turn: 4,
	compaction: 2,
	"field write": 4,
	"body edit": 2,
	patch: 2,
	branch: 1,
	rewind: 1,
	recall: 1,
	"extension message": 1,
	"mode change": 1,
	"system prompt": 1,
	reopen: 1,
	rebuild: 1,
} as const;
type StepKind = keyof typeof STEP_WEIGHTS;
/** Every seed runs these at least once, so each seed edits held entries and compacts over them. */
const MANDATORY_STEPS: readonly StepKind[] = ["turn", "field write", "field write", "body edit", "patch", "reopen"];

/** mulberry32: a small seeded generator, so a seed names one session. */
class Random {
	#state: number;

	constructor(seed: number) {
		this.#state = seed >>> 0;
	}

	next(): number {
		this.#state = (this.#state + 0x6d2b79f5) >>> 0;
		let t = this.#state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	}

	int(bound: number): number {
		return Math.floor(this.next() * bound);
	}

	chance(probability: number): boolean {
		return this.next() < probability;
	}

	pick<T>(items: readonly T[]): T {
		return items[this.int(items.length)]!;
	}

	weighted<T extends { readonly weight: number }>(items: readonly T[]): T | undefined {
		const total = items.reduce((sum, item) => sum + item.weight, 0);
		let at = this.next() * total;
		for (const item of items) {
			at -= item.weight;
			if (at < 0) return item;
		}
		return items.at(-1);
	}
}

interface Mismatch {
	readonly step: string;
	readonly entry: string;
	readonly fact: string;
	readonly detail: string;
}

interface CompactionCheck {
	readonly id: string;
	readonly record: ResumeRecord | undefined;
}

const coverage = {
	seeds: 0,
	checks: 0,
	steps: {} as Record<string, number>,
	marks: {} as Record<string, number>,
	writes: {} as Record<string, number>,
	edits: {} as Record<string, number>,
	patches: {} as Record<string, number>,
	coldEntries: 0,
	reducerStates: 0,
	records: 0,
	recordsOmitted: 0,
	ms: 0,
};

function count(table: Record<string, number>, key: string): void {
	table[key] = (table[key] ?? 0) + 1;
}

class Run {
	readonly seed: number;
	readonly rng: Random;
	readonly root: string;
	readonly cwd: string;
	readonly sessionId = crypto.randomUUID();
	readonly file: string;
	readonly masking: boolean;
	readonly binding: storeMask.StoreMaskingBinding;
	readonly mismatches: Mismatch[] = [];
	/** Entries whose held body differs from their stored line by design: this process wrote or edited them so. */
	readonly diverged = new Set<string>();
	/** Entries this process recorded, rather than read from the file. */
	readonly recordedHere = new Set<string>();
	/** Successful checkpoint results: a rewind returns to the newest one on the branch. */
	readonly checkpoints: string[] = [];
	step = "open";
	live: SessionManager | undefined;
	reads = 0;
	#counter = 0;
	readonly #reported = new Set<string>();

	constructor(seed: number, root: string, agentDir: string) {
		this.seed = seed;
		this.rng = new Random(seed * 7919);
		this.root = root;
		this.cwd = path.join(root, "project");
		this.file = path.join(root, "sessions", `2026-01-01T00-00-00-000Z_${this.sessionId}.jsonl`);
		this.masking = this.rng.chance(0.3);
		const masking = this.masking;
		this.binding = { enabled: () => masking, agentDir };
	}

	get manager(): SessionManager {
		if (!this.live) throw new Error("The live session is not open");
		return this.live;
	}

	next(): number {
		return ++this.#counter;
	}

	/** Records a mismatch between the live answer and the stored one, once per fact and entry. */
	compare(entry: string, fact: string, readLive: () => unknown, readStored: () => unknown): void {
		const difference = firstDifference(attempt(readLive), attempt(readStored));
		if (difference === undefined) return;
		const key = `${fact}\0${entry.split(" ")[0]}`;
		if (this.#reported.has(key) || this.mismatches.length >= MISMATCHES_KEPT) return;
		this.#reported.add(key);
		this.mismatches.push({ step: this.step, entry, fact, detail: difference });
	}
}

function attempt(read: () => unknown): unknown {
	try {
		return read();
	} catch (error) {
		return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
	}
}

function show(value: unknown): string {
	if (typeof value === "string") {
		return value.length > 160
			? `${JSON.stringify(value.slice(0, 80))}…(${value.length} units)…${JSON.stringify(value.slice(-60))}`
			: JSON.stringify(value);
	}
	const text = Bun.inspect(value, { depth: 4 });
	return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

/** Where `live` and `stored` first differ, with both values there; undefined when they are equal. */
function firstDifference(live: unknown, stored: unknown, at = "$"): string | undefined {
	if (Bun.deepEquals(live, stored)) return undefined;
	if (live instanceof Map && stored instanceof Map) {
		return firstDifference(Object.fromEntries(live), Object.fromEntries(stored), at);
	}
	if (Array.isArray(live) && Array.isArray(stored)) {
		for (let index = 0; index < Math.min(live.length, stored.length); index++) {
			const difference = firstDifference(live[index], stored[index], `${at}[${index}]`);
			if (difference !== undefined) return difference;
		}
		return `${at}.length: live ${live.length} | disk ${stored.length}`;
	}
	if (isRecord(live) && isRecord(stored)) {
		for (const key of new Set([...Object.keys(live), ...Object.keys(stored)])) {
			const difference = firstDifference(live[key], stored[key], `${at}.${key}`);
			if (difference !== undefined) return difference;
		}
	}
	return `${at}: live ${show(live)} | disk ${show(stored)}`;
}

function iso(seconds: number): string {
	return new Date(T0 + seconds * 1000).toISOString();
}

function setField(target: object, key: string, value: unknown): void {
	Reflect.set(target, key, value);
}

function messageOf(entry: SessionEntry): object {
	if (entry.type !== "message") throw new Error(`Entry ${entry.id} holds no message`);
	return entry.message;
}

function kindOf(entry: SessionEntry): string {
	if (entry.type === "message") {
		const { message } = entry;
		return message.role === "toolResult" ? `toolResult ${message.toolName}` : message.role;
	}
	if (entry.type === "custom" || entry.type === "custom_message") return `${entry.type} ${entry.customType}`;
	return entry.type;
}

function entryLabel(run: Run, entry: SessionEntry): string {
	const flags = [
		isColdEntry(entry) ? "cold" : "whole",
		run.recordedHere.has(entry.id) ? "recorded here" : "read from the file",
		...(run.diverged.has(entry.id) ? ["held unlike its line"] : []),
	];
	return `${entry.id} (${kindOf(entry)}; ${flags.join(", ")})`;
}

/** Image data of `bytes` bytes: under 1,024 base64 units a line keeps it inline, past that as a blob reference. */
function imageBytes(n: number, size: "inline" | "blob"): Buffer {
	return Buffer.alloc(size === "inline" ? 24 : 1200, n % 251);
}

function toolNameOf(kind: ToolKind): string {
	if (kind === "bash-checkpoint") return "bash";
	if (kind === "mcp") return "mcp__fixture__lookup";
	return kind;
}

/** The arguments a call of `kind` passes; a start marker keeps their command or path (`argumentSummary`). */
function callArguments(kind: ToolKind, n: number): Record<string, unknown> {
	switch (kind) {
		case "bash":
			return { command: `run step-${n}` };
		case "bash-checkpoint":
			return { command: `checkpoint save-${n}` };
		case "read":
			return { path: `src/file-${n}.ts` };
		case "eval":
			return { code: `1 + ${n}` };
		case "checkpoint":
			return { label: `cp-${n}` };
		case "rewind":
			return { report: `undo ${n}` };
		case "mcp":
			return { query: `rows ${n}` };
	}
}

function toolCall(kind: ToolKind, id: string, n: number): ToolCall {
	return { type: "toolCall", id, name: toolNameOf(kind), arguments: callArguments(kind, n) };
}

function assistantTurn(text: string, calls: ToolCall[], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }, ...calls],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: calls.length > 0 ? "toolUse" : "stop",
		timestamp,
	};
}

function mcpDetails(n: number): Record<string, unknown> {
	return {
		serverName: "fixture",
		mcpToolName: "lookup",
		structuredContent: { rows: [n, n + 1], note: `rows ${n}` },
		meta: { truncation: { artifactId: `artifact-${n}` } },
	};
}

function resultDetails(rng: Random, kind: ToolKind, n: number): unknown {
	switch (kind) {
		case "bash":
			return { exitCode: 0, output: `out ${n}` };
		case "bash-checkpoint":
			return {
				exitCode: 0,
				toolCommands: [{ tool: "checkpoint", mode: "execute", exitCode: 0, inner: { startedAt: iso(n) } }],
			};
		case "read":
			return { path: `src/file-${n}.ts` };
		case "eval":
			return { language: "js" };
		case "checkpoint":
			return rng.chance(0.6) ? { startedAt: iso(n), label: `cp-${n}` } : { label: `cp-${n}` };
		case "rewind":
			return { startedAt: iso(n), rewoundAt: iso(n + 1), report: `undo ${n}` };
		case "mcp":
			return mcpDetails(n);
	}
}

/** What a tool start marker records of a call's arguments (`summarizeToolArguments` in exit-diagnostics.ts). */
function argumentSummary(kind: ToolKind, n: number): Record<string, unknown> {
	if (kind === "bash") return { args: { command: `run step-${n}` } };
	if (kind === "bash-checkpoint") return { args: { command: `checkpoint save-${n}` } };
	if (kind === "read") return { args: { path: `src/file-${n}.ts` } };
	return {};
}

interface TurnOptions {
	/** Whether the start marker names its own start time; without one it starts at its entry's timestamp. */
	readonly ownStart: boolean;
	readonly image?: "inline" | "blob";
	readonly oversized?: "text" | "intent";
	readonly secret: boolean;
}

function earlierTurnOptions(run: Run): TurnOptions {
	const { rng } = run;
	return {
		ownStart: rng.chance(0.5),
		image: rng.chance(0.6) ? rng.pick(["inline", "blob"] as const) : undefined,
		oversized: rng.chance(0.2) ? rng.pick(["text", "intent"] as const) : undefined,
		secret: run.masking && rng.chance(0.6),
	};
}

function liveTurnOptions(run: Run): TurnOptions {
	const { rng } = run;
	return {
		ownStart: rng.chance(0.5),
		image: rng.chance(0.5) ? rng.pick(["inline", "blob"] as const) : undefined,
		oversized: rng.chance(0.15) ? rng.pick(["text", "intent"] as const) : undefined,
		secret: run.masking && rng.chance(0.3),
	};
}

/** Appends a prompt, a reply with one tool call, the call's start marker and its result; returns the result's id. */
function appendTurn(run: Run, manager: SessionManager, kind: ToolKind, options: TurnOptions): string {
	const n = run.next();
	const callId = `call_${run.seed}_${n}`;
	const prompt = options.secret
		? `prompt ${n} before ${SECRET} after ${BODY}`
		: options.oversized === "text"
			? `prompt ${n} ${OVERSIZED}`
			: `prompt ${n} ${BODY}`;
	const content: (TextContent | ImageContent)[] = [{ type: "text", text: prompt }];
	if (options.image) {
		content.push({ type: "image", data: imageBytes(n, options.image).toString("base64"), mimeType: "image/png" });
	}
	const userMessage: UserMessage = { role: "user", content, timestamp: T0 + n * 10 };
	const user = manager.appendMessage(userMessage);
	manager.appendMessage(assistantTurn(`reply ${n} ${BODY}`, [toolCall(kind, callId, n)], T0 + n * 10 + 1));
	const start = manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: callId,
		toolName: toolNameOf(kind),
		...argumentSummary(kind, n),
		intent: options.oversized === "intent" ? `intent ${n} ${OVERSIZED}` : `intent ${n}`,
		...(options.ownStart ? { startedAt: iso(n) } : {}),
	});
	const resultContent: (TextContent | ImageContent)[] = [
		{ type: "text", text: options.secret ? `output ${n} before ${SECRET} after ${BODY}` : `output ${n} ${BODY}` },
	];
	if (kind === "read" && options.image) {
		const data = imageBytes(n + 1, options.image).toString("base64");
		resultContent.push({ type: "image", data, mimeType: "image/png" });
	}
	const resultMessage: ToolResultMessage = {
		role: "toolResult",
		toolCallId: callId,
		toolName: toolNameOf(kind),
		content: resultContent,
		details: resultDetails(run.rng, kind, n),
		isError: false,
		timestamp: T0 + n * 10 + 2,
	};
	const result = manager.appendMessage(resultMessage);
	if (manager === run.live) {
		if (options.secret || options.oversized === "text") run.diverged.add(user);
		if (options.oversized === "intent") run.diverged.add(start);
		if (options.secret || kind === "mcp") run.diverged.add(result);
	}
	if (kind === "checkpoint" || kind === "bash-checkpoint") run.checkpoints.push(result);
	return result;
}

function appendRecall(run: Run, manager: SessionManager): void {
	const n = run.next();
	const scope = "hindsight:fixture";
	const text = `recalled ${n}`;
	const memories = [{ id: `memory-${n}`, text: `memory ${n}` }];
	manager.appendCustomEntry(MEMORY_RECALL_ENTRY_TYPE, { version: 1, scope, text, memories });
	manager.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, text, false);
	manager.appendCustomMessageEntry(MEMORY_RECALL_CHANGES_MESSAGE_TYPE, `changes ${n} ${BODY}`, false, {
		scope,
		memories,
	});
}

function appendExtensionMessage(run: Run, manager: SessionManager): string {
	const { rng } = run;
	const n = run.next();
	const content = rng.chance(0.5) ? `note ${n}` : `note ${n} ${BODY}`;
	return manager.appendCustomMessageEntry(rng.pick(CUSTOM_MESSAGE_TYPES), content, rng.chance(0.5), {
		fromParent: rng.chance(0.6),
		text: `note ${n}`,
	});
}

function appendModeChange(run: Run, manager: SessionManager): string {
	const { rng } = run;
	const n = run.next();
	if (rng.chance(0.3)) return manager.appendModeChange("default");
	const objective = rng.chance(0.5) ? `goal ${n}` : `goal ${n} ${BODY}`;
	return manager.appendModeChange(
		"plan",
		rng.chance(0.7) ? { approvedPlanFilePath: `plans/plan-${n}.md`, objective } : { objective },
	);
}

function appendSystemPrompt(run: Run, manager: SessionManager): string {
	const { rng } = run;
	const n = run.next();
	const blocks = [rng.chance(0.5) ? `block ${n}` : `block ${n} ${BODY}`];
	const data = rng.chance(0.2)
		? {
				modelKey: "append-only",
				digest: `prompt-${n}`,
				blocks,
				reasoningBoundary: { through: n, epoch: `epoch-${n}` },
			}
		: {
				digest: `prompt-${n}`,
				blocks,
				toolNames: ["bash"],
				skills: [],
				operatorDigest: "operator",
				toolCommandNames: ["lookup"],
				requestSwitches: { pruneToolDescriptions: rng.chance(0.5), intentTracing: rng.chance(0.5) },
			};
	// A reply's base prompt journaled for readers of the journal (`SessionTools.recordPromptDigest`), which no replay
	// reads. Chosen by `n`, so each seed's random draws stay as they were.
	if (n % 5 === 0 && !("modelKey" in data)) {
		return manager.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, { digest: data.digest, blocks, journalOnly: true });
	}
	return manager.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, data);
}

/** Compacts the branch, keeping from one of its newest prompts, and builds the context as a session does after. */
function compact(run: Run, manager: SessionManager): CompactionCheck | undefined {
	const branch = manager.getBranch();
	const last = branch.findLastIndex(entry => entry.type === "compaction");
	const prompts = branch.filter(
		(entry, index) => index > last && entry.type === "message" && entry.message.role === "user",
	);
	if (prompts.length === 0) return undefined;
	const kept = prompts.length > 1 && run.rng.chance(0.7) ? prompts[prompts.length - 2]! : prompts[prompts.length - 1]!;
	const n = run.next();
	const id = manager.appendCompaction(
		`summary ${n} ${BODY}`,
		undefined,
		kept.id,
		1000 + n,
		run.rng.chance(0.25) ? { details: { kind: "experimental-context-rollover" } } : {},
	);
	const entry = manager.getEntry(id);
	const record = entry?.type === "compaction" ? readResumeRecord(entry, manager.getSessionId()) : undefined;
	manager.buildSessionContext();
	return { id, record };
}

/**
 * The earlier process: lines written directly, as an older build or another writer leaves them, then appends made
 * through a SessionManager, which truncates, strips, masks and externalizes as it writes.
 */
async function writeEarlierProcess(run: Run): Promise<void> {
	const { rng } = run;
	await fs.mkdir(run.cwd, { recursive: true });
	await fs.mkdir(path.dirname(run.file), { recursive: true });
	const blobs = new BlobStore(getBlobsDir());
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: run.sessionId,
		timestamp: iso(0),
		cwd: run.cwd,
	};
	const lines: object[] = [header];
	let leaf: string | null = null;
	let clock = 0;
	const add = (id: string, fields: object, parentId: string | null = leaf): string => {
		lines.push({ ...fields, id, parentId, timestamp: iso(++clock) });
		leaf = id;
		return id;
	};
	const rawTurn = (n: number): void => {
		const kind = rng.pick(["bash", "read", "eval", "checkpoint", "bash-checkpoint"] as const);
		const callId = `call_raw_${n}`;
		const size = rng.chance(0.5) ? rng.pick(["inline", "blob"] as const) : undefined;
		// As this build's persistence writes an image: a blob reference only where it externalizes one, else inline.
		// The record built from the file writes each entry's line again, which gives back only such a line.
		const data =
			size === "blob"
				? blobs.putSync(imageBytes(n, size), { extension: "png" }).ref
				: size && imageBytes(n, size).toString("base64");
		const image = data ? [{ type: "image", data, mimeType: "image/png" }] : [];
		add(`r${n}u`, {
			type: "message",
			message: { role: "user", content: [{ type: "text", text: `raw ${n} ${BODY}` }, ...image], timestamp: T0 + n },
		});
		add(`r${n}a`, {
			type: "message",
			message: assistantTurn(`raw reply ${n} ${BODY}`, [toolCall(kind, callId, n)], T0 + n),
		});
		add(`r${n}x`, {
			type: "custom",
			customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
			data: {
				toolCallId: callId,
				toolName: toolNameOf(kind),
				...argumentSummary(kind, n),
				intent: `raw intent ${n}`,
				...(rng.chance(0.5) ? { startedAt: iso(n) } : {}),
			},
		});
		add(`r${n}r`, {
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: callId,
				toolName: toolNameOf(kind),
				content: [{ type: "text", text: `raw output ${n} ${BODY}` }],
				details: resultDetails(rng, kind, n),
				isError: false,
				timestamp: T0 + n,
			},
		});
		if (kind === "checkpoint" || kind === "bash-checkpoint") run.checkpoints.push(`r${n}r`);
	};

	const rawTurns = 2 + rng.int(3);
	for (let n = 1; n <= rawTurns; n++) rawTurn(n);
	if (rng.chance(0.5)) {
		const main = leaf;
		add("rs1", { type: "message", message: { role: "user", content: `side ${BODY}`, timestamp: T0 } }, "r1r");
		add("rs2", { type: "message", message: assistantTurn(`side reply ${BODY}`, [], T0) });
		leaf = main;
	}
	add("rn", {
		type: "custom_message",
		customType: rng.pick(CUSTOM_MESSAGE_TYPES),
		content: rng.chance(0.5) ? "raw note" : `raw note ${BODY}`,
		display: true,
		details: { fromParent: rng.chance(0.5), text: "raw" },
	});
	add("rm", { type: "mode_change", mode: "plan", data: { approvedPlanFilePath: "plans/raw.md", objective: "raw" } });
	add("rp", {
		type: "custom",
		customType: SYSTEM_PROMPT_CUSTOM_TYPE,
		data: {
			digest: "raw-prompt",
			blocks: ["raw block"],
			toolNames: ["bash"],
			skills: [],
			operatorDigest: "operator",
			toolCommandNames: ["lookup"],
			requestSwitches: { pruneToolDescriptions: false, intentTracing: true },
		},
	});
	if (rng.chance(0.7)) {
		add("rc", {
			type: "compaction",
			summary: `raw summary ${BODY}`,
			firstKeptEntryId: `r${rawTurns}u`,
			tokensBefore: 1000,
		});
	}
	rawTurn(rawTurns + 1);
	await Bun.write(run.file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));

	const writer = await SessionManager.open(run.file, undefined, new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		writer.setStoreMasking(run.binding);
		const before = 1 + rng.int(3);
		for (let index = 0; index < before; index++)
			appendTurn(run, writer, rng.pick(TOOL_KINDS), earlierTurnOptions(run));
		if (rng.chance(0.6)) appendExtensionMessage(run, writer);
		if (rng.chance(0.6)) appendModeChange(run, writer);
		if (rng.chance(0.6)) appendSystemPrompt(run, writer);
		if (rng.chance(0.4)) appendRecall(run, writer);
		appendTurn(run, writer, rng.pick(TOOL_KINDS), earlierTurnOptions(run));
		await writer.flush();
		compact(run, writer);
		// Read whole by the live process: loaded entries past the newest cut, images among them.
		const after = 1 + rng.int(2);
		for (let index = 0; index < after; index++) {
			appendTurn(run, writer, rng.pick(TOOL_KINDS), { ...earlierTurnOptions(run), image: "blob" });
		}
		await writer.flush();
	} finally {
		await writer.close();
	}
}

async function openLive(run: Run): Promise<SessionManager> {
	const manager = await SessionManager.open(run.file, undefined, new FileSessionStorage(), {
		suppressBreadcrumb: true,
		coldStore: true,
	});
	manager.setStoreMasking(run.binding);
	if (!manager.isHistoryLoaded()) await manager.loadHistory();
	return manager;
}

/** The session file as another process reads it: a copy, opened with no cold store, every entry loaded. */
async function readStored(run: Run): Promise<{ manager: SessionManager; dir: string }> {
	const dir = path.join(run.root, "stored", String(++run.reads));
	await fs.mkdir(dir, { recursive: true });
	const copy = path.join(dir, path.basename(run.file));
	await fs.copyFile(run.file, copy);
	const manager = await SessionManager.open(copy, undefined, new FileSessionStorage(), {
		suppressBreadcrumb: true,
		coldStore: false,
	});
	if (!manager.isHistoryLoaded()) await manager.loadHistory();
	return { manager, dir };
}

/** Each own symbol of `entry` and of its cold message, with the object that holds it. */
function hiddenSlots(entry: SessionEntry): [object, symbol][] {
	const slots: [object, symbol][] = [];
	for (const symbol of Object.getOwnPropertySymbols(entry)) {
		slots.push([entry, symbol]);
		const value: unknown = Reflect.get(entry, symbol);
		if (symbol.description === "omp.coldMessage" && typeof value === "object" && value !== null) {
			for (const inner of Object.getOwnPropertySymbols(value)) slots.push([value, inner]);
		}
	}
	return slots;
}

function compareMarks(run: Run, entry: SessionEntry, stored: SessionEntry): void {
	const label = entryLabel(run, entry);
	for (const [holder, symbol] of hiddenSlots(entry)) {
		const name = symbol.description ?? String(symbol);
		if (Object.hasOwn(NOT_FACTS, name)) continue;
		const readers = MARK_READERS[name];
		if (!readers) {
			run.compare(
				label,
				`hidden slot ${name}`,
				() => "a slot MARK_READERS does not list",
				() => "a listed mark",
			);
			continue;
		}
		if (Reflect.get(holder, symbol) === undefined) continue;
		count(coverage.marks, name);
		for (const reader of readers) {
			run.compare(
				label,
				`${name} via ${reader.name}`,
				() => reader.read(entry),
				() => reader.read(stored),
			);
		}
	}
}

function compareReducers(
	run: Run,
	held: readonly SessionEntry[],
	read: readonly SessionEntry[],
	readById: ReadonlyMap<string, SessionEntry>,
	heldBranch: readonly string[],
	readBranch: readonly string[],
): void {
	const folded = held.map(entry => (run.diverged.has(entry.id) ? (readById.get(entry.id) ?? entry) : entry));
	const builtAt = Date.now();
	const heldStates = attempt(() => foldSessionReducers(folded, new Set(heldBranch), builtAt));
	const readStates = attempt(() => foldSessionReducers(read, new Set(readBranch), builtAt));
	if (!isReducerSnapshot(heldStates) || !isReducerSnapshot(readStates)) {
		run.compare(
			"(session)",
			"every reducer folded",
			() => heldStates,
			() => readStates,
		);
		return;
	}
	for (const { id } of sessionReducerIdentities()) {
		coverage.reducerStates++;
		run.compare(
			"(session)",
			`reducer ${id} folded over the held entries`,
			() => decodeReducerState(heldStates, id),
			() => decodeReducerState(readStates, id),
		);
	}
}

function isReducerSnapshot(value: unknown): value is ResumeRecord["reducers"] {
	return isRecord(value) && typeof value.digest === "string" && isRecord(value.states);
}

/** `record` as a reader takes it: each reducer's state decoded, the carried entries as their JSON holds them. */
function asRead(record: ResumeRecord) {
	const { reducers, carried, ...fields } = record;
	const states: Record<string, unknown> = {};
	for (const id of Object.keys(reducers.states)) states[id] = decodeReducerState(reducers, id);
	return { fields, digest: reducers.digest, states, carried: JSON.parse(JSON.stringify(carried)) as unknown };
}

function compareRecord(run: Run, fact: string, record: ResumeRecord, reference: ResumeRecord): void {
	const live = asRead(record);
	const built = asRead(reference);
	run.compare(
		"(session)",
		`${fact}: fields`,
		() => live.fields,
		() => built.fields,
	);
	run.compare(
		"(session)",
		`${fact}: reducer digest`,
		() => live.digest,
		() => built.digest,
	);
	run.compare(
		"(session)",
		`${fact}: carried entries`,
		() => live.carried,
		() => built.carried,
	);
	for (const id of new Set([...Object.keys(live.states), ...Object.keys(built.states)])) {
		run.compare(
			"(session)",
			`${fact}: state of ${id}`,
			() => live.states[id],
			() => built.states[id],
		);
	}
}

/**
 * The record `compaction` holds and the one its line holds, each against a record built from the stored reading:
 * every entry before the compaction as its line holds it, masked as the live session masks.
 */
function compareResumeRecord(
	run: Run,
	stored: SessionManager,
	read: readonly SessionEntry[],
	readById: ReadonlyMap<string, SessionEntry>,
	compaction: CompactionCheck,
): void {
	const { record } = compaction;
	if (!record) {
		coverage.recordsOmitted++;
		return;
	}
	const entry = readById.get(compaction.id);
	if (!entry || entry.type !== "compaction") {
		run.compare(
			"(session)",
			"the compaction's line",
			() => compaction.id,
			() => entry?.type,
		);
		return;
	}
	const { resume: written, ...bare } = entry;
	const mask = run.manager.storeMask();
	const blobs = new BlobStore(getBlobsDir());
	const targets = { get: (id: string) => readById.get(id) };
	const reference = buildResumeRecordCandidate({
		sessionId: stored.getSessionId(),
		entries: read.slice(0, read.indexOf(entry)),
		path: entry.parentId === null ? [] : stored.getBranch(entry.parentId),
		compaction: bare,
		copy: source => {
			const masked = isEntryPatchRecord(source)
				? maskEntryPatchRecord(source as CustomEntry, targets, mask, "live")
				: maskSessionEntry(source, mask, "live");
			return JSON.parse(persistedEntryText(masked, blobs)) as SessionEntry;
		},
		held: id => readById.get(id),
		holdsEveryEntry: true,
		now: record.builtAt,
		storeMaskRules: record.storeMaskRules,
	});
	coverage.records++;
	if (!reference) {
		run.compare(
			"(session)",
			"resume record built from the file",
			() => "built",
			() => "no record",
		);
		return;
	}
	compareRecord(run, "resume record the compaction holds", record, reference);
	const writtenRecord = written ? readResumeRecord(entry, stored.getSessionId()) : undefined;
	if (writtenRecord) compareRecord(run, "resume record the compaction's line holds", writtenRecord, reference);
}

async function check(run: Run, compaction?: CompactionCheck): Promise<void> {
	const live = run.manager;
	await live.flush();
	coverage.checks++;
	const { manager: stored, dir } = await readStored(run);
	try {
		const held = live.getEntries();
		const read = stored.getEntries();
		const readById = new Map(read.map(entry => [entry.id, entry]));
		const heldBranch = live.getBranch().map(entry => entry.id);
		const readBranch = stored.getBranch().map(entry => entry.id);
		run.compare(
			"(session)",
			"entries in file order",
			() => held.map(entry => entry.id),
			() => read.map(e => e.id),
		);
		run.compare(
			"(session)",
			"the branch",
			() => heldBranch,
			() => readBranch,
		);
		for (const entry of held) {
			if (!isColdEntry(entry)) continue;
			const storedEntry = readById.get(entry.id);
			if (!storedEntry) continue;
			coverage.coldEntries++;
			compareMarks(run, entry, storedEntry);
		}
		compareReducers(run, held, read, readById, heldBranch, readBranch);
		if (compaction) compareResumeRecord(run, stored, read, readById, compaction);
	} finally {
		await stored.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
}

interface FieldWrite {
	readonly name: string;
	readonly weight: number;
	readonly apply: (entry: SessionEntry) => void;
}

/**
 * Writes to fields a caller reaches through `getEntries`, made through `updateEntryBody` and persisted by
 * `rewriteEntries`, as the API asks.
 */
function fieldWrites(run: Run, entry: SessionEntry): FieldWrite[] {
	const { rng } = run;
	const startMarker = entry.type === "custom" && entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE;
	const writes: FieldWrite[] = [
		{
			name: "timestamp",
			weight: startMarker ? 4 : 1,
			apply: target => {
				const at = Date.parse(target.timestamp);
				const later = (Number.isFinite(at) ? at : T0) + (1 + rng.int(3600)) * 1000;
				setField(target, "timestamp", new Date(later).toISOString());
			},
		},
	];
	if (entry.type === "message") {
		const { message } = entry;
		const messageTimestamp: FieldWrite = {
			name: "message timestamp",
			weight: 1,
			apply: target => setField(messageOf(target), "timestamp", T0 + rng.int(1e6)),
		};
		if (message.role === "toolResult") {
			const { isError, toolName } = message;
			const otherNames = RESULT_TOOL_NAMES.filter(name => name !== toolName);
			writes.push(
				{ name: "isError", weight: 3, apply: target => setField(messageOf(target), "isError", !isError) },
				{
					name: "toolName",
					weight: 3,
					apply: target => setField(messageOf(target), "toolName", rng.pick(otherNames)),
				},
				messageTimestamp,
			);
		} else if (message.role === "assistant") {
			const stopReason = message.stopReason === "stop" ? "toolUse" : "stop";
			writes.push(messageTimestamp, {
				name: "stopReason",
				weight: 1,
				apply: target => setField(messageOf(target), "stopReason", stopReason),
			});
		}
	} else if (entry.type === "custom_message") {
		const { customType } = entry;
		const otherTypes = CUSTOM_MESSAGE_TYPES.filter(type => type !== customType);
		const fromParent = isRecord(entry.details) && entry.details.fromParent === true;
		const excluded = entry.excludeFromContext === true;
		writes.push(
			{ name: "customType", weight: 2, apply: target => setField(target, "customType", rng.pick(otherTypes)) },
			{
				name: "details",
				weight: 2,
				apply: target => setField(target, "details", { fromParent: !fromParent, text: "rewritten" }),
			},
			{ name: "excludeFromContext", weight: 1, apply: target => setField(target, "excludeFromContext", !excluded) },
		);
	} else if (entry.type === "mode_change") {
		const mode = entry.mode === "plan" ? "default" : "plan";
		writes.push(
			{
				name: "data",
				weight: 3,
				apply: target =>
					setField(
						target,
						"data",
						rng.chance(0.5)
							? { approvedPlanFilePath: `plans/rewritten-${run.next()}.md` }
							: { objective: "rewritten" },
					),
			},
			{ name: "mode", weight: 1, apply: target => setField(target, "mode", mode) },
		);
	} else if (entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE) {
		writes.push({
			name: "data",
			weight: 2,
			apply: target =>
				setField(target, "data", {
					modelKey: "append-only",
					digest: `rewritten-${run.next()}`,
					blocks: ["rewritten"],
				}),
		});
	}
	return writes;
}

interface BodyEdit {
	readonly name: string;
	/** Whether the edit leaves the held body unlike the line persistence writes for it. */
	readonly diverges: boolean;
	readonly apply: (entry: SessionEntry) => void;
}

/** Changes `updateEntryBody` makes to an entry it has made whole, each replacing a field. */
function bodyEdits(run: Run, entry: SessionEntry, n: number): BodyEdit[] {
	const text = (body: string): TextContent[] => [{ type: "text", text: body }];
	const image = (): ImageContent => ({
		type: "image",
		data: imageBytes(n, "blob").toString("base64"),
		mimeType: "image/png",
	});
	if (entry.type === "message") {
		const role = entry.message.role;
		if (role === "user") {
			return [
				{
					name: "prompt text",
					diverges: false,
					apply: t => setField(messageOf(t), "content", `edited ${n} ${BODY}`),
				},
				{
					name: "oversized prompt",
					diverges: true,
					apply: t => setField(messageOf(t), "content", `edited ${n} ${OVERSIZED}`),
				},
				{
					name: "prompt image",
					diverges: false,
					apply: t => setField(messageOf(t), "content", [...text(`edited ${n} ${BODY}`), image()]),
				},
			];
		}
		if (role === "toolResult") {
			const edits: BodyEdit[] = [
				{
					name: "result text",
					diverges: false,
					apply: t => setField(messageOf(t), "content", text(`edited ${n} ${BODY}`)),
				},
				{
					name: "oversized result",
					diverges: true,
					apply: t => setField(messageOf(t), "content", text(`edited ${n} ${OVERSIZED}`)),
				},
				{
					name: "result image",
					diverges: false,
					apply: t => setField(messageOf(t), "content", [...text(`edited ${n}`), image()]),
				},
				{ name: "MCP details", diverges: true, apply: t => setField(messageOf(t), "details", mcpDetails(n)) },
				{
					name: "isError",
					diverges: false,
					apply: t => setField(messageOf(t), "isError", Reflect.get(messageOf(t), "isError") !== true),
				},
			];
			if (entry.message.toolName === "bash") {
				edits.push({
					name: "checkpoint command",
					diverges: false,
					apply: t => {
						const details: unknown = Reflect.get(messageOf(t), "details");
						const transported = isRecord(details) && Array.isArray(details.toolCommands);
						setField(
							messageOf(t),
							"details",
							transported
								? { exitCode: 0, output: `edited ${n}` }
								: { exitCode: 0, toolCommands: [{ tool: "checkpoint", mode: "execute", exitCode: 0 }] },
						);
					},
				});
			}
			return edits;
		}
		if (role === "assistant") {
			const calls = (t: SessionEntry): AssistantMessage["content"] =>
				(Reflect.get(messageOf(t), "content") as AssistantMessage["content"]).slice();
			return [
				{
					name: "calls dropped",
					diverges: false,
					apply: t =>
						setField(
							messageOf(t),
							"content",
							calls(t).filter(block => block.type !== "toolCall"),
						),
				},
				{
					name: "call renamed eval",
					diverges: false,
					apply: t =>
						setField(
							messageOf(t),
							"content",
							calls(t).map(block => (block.type === "toolCall" ? { ...block, name: "eval" } : block)),
						),
				},
				{
					name: "call arguments",
					diverges: false,
					apply: t =>
						setField(
							messageOf(t),
							"content",
							calls(t).map(block =>
								block.type === "toolCall" ? { ...block, arguments: { command: `edited ${n}` } } : block,
							),
						),
				},
			];
		}
		return [];
	}
	if (entry.type === "custom" && entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE) {
		const data = (t: SessionEntry): Record<string, unknown> => {
			const value: unknown = Reflect.get(t, "data");
			return isRecord(value) ? { ...value } : {};
		};
		return [
			{
				name: "start time dropped",
				diverges: false,
				apply: t => {
					const { startedAt: _dropped, ...rest } = data(t);
					setField(t, "data", rest);
				},
			},
			{
				name: "own start time",
				diverges: false,
				apply: t => setField(t, "data", { ...data(t), startedAt: iso(n) }),
			},
			{ name: "intent", diverges: false, apply: t => setField(t, "data", { ...data(t), intent: `edited ${n}` }) },
			{
				name: "oversized intent",
				diverges: true,
				apply: t => setField(t, "data", { ...data(t), intent: `edited ${n} ${OVERSIZED}` }),
			},
			{
				name: "call id",
				diverges: false,
				apply: t => setField(t, "data", { ...data(t), toolCallId: `edited_${n}` }),
			},
		];
	}
	if (entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE) {
		return [
			{
				name: "append-only prompt",
				diverges: false,
				apply: t => setField(t, "data", { modelKey: "append-only", digest: `edited-${n}`, blocks: [BODY] }),
			},
			{
				name: "request switches",
				diverges: false,
				apply: t => {
					const value: unknown = Reflect.get(t, "data");
					setField(t, "data", {
						...(isRecord(value) ? value : {}),
						requestSwitches: { pruneToolDescriptions: true, intentTracing: n % 2 === 0 },
					});
				},
			},
			{
				name: "journal-only prompt",
				diverges: false,
				apply: t => setField(t, "data", { digest: `edited-${n}`, blocks: [BODY], journalOnly: true }),
			},
		];
	}
	if (entry.type === "custom_message") {
		return [
			{
				name: "fromParent",
				diverges: false,
				apply: t => {
					const details: unknown = Reflect.get(t, "details");
					const fromParent = isRecord(details) && details.fromParent === true;
					setField(t, "details", { ...(isRecord(details) ? details : {}), fromParent: !fromParent });
				},
			},
			{
				name: "customType",
				diverges: false,
				apply: t => setField(t, "customType", run.rng.pick(CUSTOM_MESSAGE_TYPES)),
			},
			{
				name: "excludeFromContext",
				diverges: false,
				apply: t => setField(t, "excludeFromContext", Reflect.get(t, "excludeFromContext") !== true),
			},
		];
	}
	if (entry.type === "mode_change") {
		return [
			{
				name: "plan file",
				diverges: false,
				apply: t => setField(t, "data", { approvedPlanFilePath: `plans/edited-${n}.md`, objective: BODY }),
			},
			{ name: "no plan file", diverges: false, apply: t => setField(t, "data", { objective: `edited ${n}` }) },
		];
	}
	return [];
}

interface Patch {
	readonly name: string;
	readonly diverges: boolean;
	readonly patch: EntryPatch;
}

/** Field updates `patchEntries` records as an `entry_patch` line (or a rewrite, for a target whose line is long). */
function patchesFor(entry: SessionEntry, n: number): Patch[] {
	const text = (body: string): TextContent[] => [{ type: "text", text: body }];
	if (entry.type === "message") {
		const role = entry.message.role;
		if (role !== "user" && role !== "toolResult" && role !== "assistant") return [];
		const patches: Patch[] = [
			{
				name: "content elided",
				diverges: false,
				patch: { entryId: entry.id, message: { content: text(`[elided ${n}]`) } },
			},
		];
		if (role !== "assistant") {
			patches.push({
				name: "oversized content",
				diverges: true,
				patch: { entryId: entry.id, message: { content: text(`[patched ${n}] ${OVERSIZED}`) } },
			});
		}
		if (role === "toolResult") {
			patches.push({
				name: "prunedAt",
				diverges: false,
				patch: { entryId: entry.id, message: { prunedAt: T0 + n } },
			});
		}
		return patches;
	}
	if (entry.type === "custom_message") {
		const patch: EntryPatch = { entryId: entry.id, entry: { content: `[elided ${n}]` } };
		return [{ name: "content elided", diverges: false, patch }];
	}
	return [];
}

/** A target among `entries`: one read from the file, or one cold, as often as `preferLoaded` and `preferCold` say. */
function pickTarget<T>(
	run: Run,
	entries: readonly SessionEntry[],
	options: (entry: SessionEntry) => readonly T[],
	preferLoaded: number,
	preferCold: number,
): { entry: SessionEntry; options: readonly T[] } | undefined {
	let pool = entries.filter(entry => options(entry).length > 0);
	const loaded = pool.filter(entry => !run.recordedHere.has(entry.id));
	if (loaded.length > 0 && run.rng.chance(preferLoaded)) pool = loaded;
	const cold = pool.filter(isColdEntry);
	if (cold.length > 0 && run.rng.chance(preferCold)) pool = cold;
	if (pool.length === 0) return undefined;
	const entry = run.rng.pick(pool);
	return { entry, options: options(entry) };
}

async function runStep(run: Run, kind: StepKind): Promise<{ detail: string; compaction?: CompactionCheck }> {
	const { rng } = run;
	const live = run.manager;
	switch (kind) {
		case "turn": {
			const tool = rng.pick(TOOL_KINDS);
			const options = liveTurnOptions(run);
			const result = appendTurn(run, live, tool, options);
			if (rng.chance(0.4)) live.buildSessionContext();
			const traits = [
				options.ownStart ? "own start time" : "start at the entry's timestamp",
				...(options.image ? [`${options.image} image`] : []),
				...(options.oversized ? [`oversized ${options.oversized}`] : []),
				...(options.secret ? ["secret"] : []),
			];
			return { detail: `${tool} turn, ${traits.join(", ")} (result ${result})` };
		}
		case "compaction": {
			await live.flush();
			let made = compact(run, live);
			if (!made) {
				appendTurn(run, live, "bash", { ownStart: true, secret: false });
				await live.flush();
				made = compact(run, live);
			}
			if (!made) return { detail: "no prompt to keep" };
			return {
				detail: `compaction ${made.id} ${made.record ? "with" : "without"} a resume record`,
				compaction: made,
			};
		}
		case "field write": {
			const entries = live.getEntries();
			const cold = entries.filter(isColdEntry);
			const pool = cold.length > 0 && rng.chance(0.85) ? cold : entries;
			// Kind by kind, each by the weight of the writes it offers: the few entries of a kind a mark answers for are
			// written as often as the many turns, and a kind whose only field to write is a timestamp no mark reads less.
			const kinds = [
				...Map.groupBy(pool, entry =>
					entry.type === "message"
						? `message ${entry.message.role}`
						: entry.type === "custom"
							? `custom ${entry.customType}`
							: entry.type,
				).values(),
			];
			const kind = rng.weighted(
				kinds.map(group => ({
					group,
					weight: fieldWrites(run, group[0]!).reduce((sum, write) => sum + write.weight, 0),
				})),
			);
			if (!kind) return { detail: "nothing to write" };
			const entry = rng.pick(kind.group);
			const write = rng.weighted(fieldWrites(run, entry))!;
			const label = entryLabel(run, entry);
			count(coverage.writes, `${kindOf(entry)}.${write.name}${isColdEntry(entry) ? " (cold)" : ""}`);
			live.updateEntryBody(entry.id, target => write.apply(target));
			await live.rewriteEntries();
			return { detail: `${write.name} written by updateEntryBody on ${label}` };
		}
		case "body edit": {
			const n = run.next();
			const target = pickTarget(run, live.getEntries(), entry => bodyEdits(run, entry, n), 0.7, 0.6);
			if (!target) return { detail: "nothing to edit" };
			const edit = rng.pick(target.options);
			const label = entryLabel(run, target.entry);
			live.updateEntryBody(target.entry.id, entry => edit.apply(entry));
			if (edit.diverges) run.diverged.add(target.entry.id);
			count(coverage.edits, `${kindOf(target.entry)}.${edit.name}`);
			await live.rewriteEntries();
			return { detail: `${edit.name} set by updateEntryBody on ${label}` };
		}
		case "patch": {
			const n = run.next();
			const target = pickTarget(run, live.getEntries(), entry => patchesFor(entry, n), 0.6, 0.6);
			if (!target) return { detail: "nothing to patch" };
			const patch = rng.pick(target.options);
			const label = entryLabel(run, target.entry);
			const before = new Set(live.getEntries().map(entry => entry.id));
			await live.patchEntries([patch.patch]);
			if (patch.diverges) {
				run.diverged.add(target.entry.id);
				for (const entry of live.getEntries()) if (!before.has(entry.id)) run.diverged.add(entry.id);
			}
			count(coverage.patches, `${kindOf(target.entry)}.${patch.name}`);
			return { detail: `${patch.name} patched on ${label}` };
		}
		case "branch": {
			const branch = live.getBranch();
			if (branch.length < 4) return runStep(run, "turn");
			const from = branch[1 + rng.int(branch.length - 3)]!;
			live.branchWithSummary(from.id, `branch ${run.next()} ${BODY}`);
			appendTurn(run, live, rng.pick(TOOL_KINDS), liveTurnOptions(run));
			live.buildSessionContext();
			return { detail: `branch from ${entryLabel(run, from)}` };
		}
		case "rewind": {
			const onBranch = new Set(live.getBranch().map(entry => entry.id));
			const checkpoint =
				run.checkpoints.findLast(id => onBranch.has(id)) ??
				appendTurn(run, live, rng.chance(0.5) ? "checkpoint" : "bash-checkpoint", liveTurnOptions(run));
			appendTurn(run, live, "rewind", liveTurnOptions(run));
			live.branch(checkpoint);
			const n = run.next();
			live.appendCustomMessageEntry(REWIND_REPORT_MESSAGE_TYPE, `Rewound.\nReport:\nundo ${n}`, true, {
				startedAt: iso(n),
				rewoundAt: iso(n + 1),
				report: `undo ${n}`,
			});
			live.buildSessionContext();
			return { detail: `rewind to ${checkpoint}` };
		}
		case "recall":
			appendRecall(run, live);
			return { detail: "recall entry, hidden recall message and recall changes" };
		case "extension message":
			return { detail: `extension message ${appendExtensionMessage(run, live)}` };
		case "mode change":
			return { detail: `mode change ${appendModeChange(run, live)}` };
		case "system prompt":
			return { detail: `stored system prompt ${appendSystemPrompt(run, live)}` };
		case "reopen":
			await live.close();
			run.live = await openLive(run);
			run.diverged.clear();
			run.recordedHere.clear();
			return { detail: "the session file opened again" };
		case "rebuild":
			live.buildSessionContext();
			live.recoolEntries();
			return { detail: "context built and entries made cold again" };
	}
}

function program(rng: Random): StepKind[] {
	const kinds = Object.keys(STEP_WEIGHTS) as StepKind[];
	const steps: StepKind[] = [...MANDATORY_STEPS];
	const extra = 6 + rng.int(6);
	for (let index = 0; index < extra; index++) {
		steps.push(rng.weighted(kinds.map(kind => ({ kind, weight: STEP_WEIGHTS[kind] })))!.kind);
	}
	for (let index = steps.length - 1; index > 0; index--) {
		const other = rng.int(index + 1);
		[steps[index], steps[other]] = [steps[other]!, steps[index]!];
	}
	// The record of a last compaction folds whatever the steps before it changed.
	steps.push("field write", "compaction");
	return steps;
}

async function runSeed(run: Run): Promise<void> {
	await writeEarlierProcess(run);
	run.live = await openLive(run);
	await check(run);
	const steps = program(run.rng);
	for (let index = 0; index < steps.length; index++) {
		const kind = steps[index]!;
		count(coverage.steps, kind);
		run.step = `#${index + 1} ${kind}`;
		const known = new Set(run.manager.getEntries().map(entry => entry.id));
		let outcome: { detail: string; compaction?: CompactionCheck };
		try {
			outcome = await runStep(run, kind);
		} catch (error) {
			throw new Error(`seed ${run.seed}, step ${run.step}: ${error instanceof Error ? error.stack : String(error)}`);
		}
		if (kind !== "reopen") {
			for (const entry of run.manager.getEntries()) if (!known.has(entry.id)) run.recordedHere.add(entry.id);
		}
		run.step = `#${index + 1} ${outcome.detail}`;
		await check(run, outcome.compaction);
	}
}

function report(run: Run): string {
	const lines = [
		`seed ${run.seed}${run.masking ? " (store masking on)" : ""}: ` +
			"the live session and a fresh reading of its file answer differently",
	];
	for (const mismatch of run.mismatches) {
		const { step, entry, fact, detail } = mismatch;
		lines.push(`- step ${step}`, `  entry ${entry}`, `  fact  ${fact}`, `  ${detail}`);
	}
	return lines.join("\n");
}

describe("facts kept in memory for cold entries against a fresh reading of the session file", () => {
	let agentRoot: TempDir;
	let agentDir: string;

	beforeAll(async () => {
		agentRoot = TempDir.createSync("@omp-cold-equivalence-agent-");
		agentDir = agentRoot.join("agent");
		await fs.mkdir(agentDir, { recursive: true });
		// The secret is held only under the agent dir the sessions bind, never this machine's environment.
		const held = new storeMask.SessionStoreMasker({ env: () => ({ SERVICE_API_KEY: SECRET }), agentDir });
		spyOn(storeMask, "processSessionStoreMasker").mockImplementation(dir =>
			dir === agentDir ? held : new storeMask.SessionStoreMasker({ env: () => ({}), agentDir: dir }),
		);
	});

	afterAll(async () => {
		vi.restoreAllMocks();
		await agentRoot.remove();
	});

	it("names the readers of every mark the cold-entry registry lists", () => {
		const unlisted = COLD_ENTRY_MARKS.map(mark => mark.description ?? String(mark)).filter(
			name => !Object.hasOwn(MARK_READERS, name),
		);
		expect(unlisted).toEqual([]);
	});

	// The marks answer for changes the session is told of (COLD_ENTRY_MARKS); a field written in place with no notice,
	// past any setter, leaves them as they were. This pins that boundary: the mark keeps its old answer, unlike a reading
	// of the entry's fields, until a notice that names no entry drops every mark; recorded again from the fields (by the
	// facts the notice finds again, or by the next read), it then holds the new answer. The load keeps the marks it
	// records.
	it("keeps a mark's answer over a write the session is not told of, until a notice drops it", async () => {
		using dir = TempDir.createSync("@omp-cold-unannounced-");
		const file = path.join(dir.path(), "session.jsonl");
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "unannounced",
			timestamp: iso(0),
			cwd: dir.path(),
		};
		const lines: object[] = [header];
		let parentId: string | null = null;
		const add = (fields: { id: string } & Record<string, unknown>): void => {
			lines.push({ ...fields, parentId, timestamp: iso(lines.length) });
			parentId = fields.id;
		};
		add({ type: "message", id: "request", message: { role: "user", content: `request ${BODY}`, timestamp: 1 } });
		add({
			type: "custom_message",
			id: "voice",
			customType: LIVE_DELEGATION_MESSAGE_TYPE,
			content: BODY,
			display: false,
		});
		add({ type: "message", id: "keep", message: { role: "user", content: `keep ${BODY}`, timestamp: 2 } });
		add({ type: "compaction", id: "compaction", summary: "summary", firstKeptEntryId: "keep", tokensBefore: 1000 });
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore: true,
		});
		try {
			const entry = manager.getEntries().find(candidate => candidate.id === "voice");
			if (entry?.type !== "custom_message") throw new Error("No custom message");
			expect(isColdEntry(entry)).toBe(true);
			expect(coldLiveVoiceScopeMark(entry)).toBe("open");
			Object.defineProperty(entry, "customType", {
				value: LIVE_ENDED_MESSAGE_TYPE,
				writable: true,
				enumerable: true,
				configurable: true,
			});
			expect(customMessageLiveVoiceScope(entry)).toBe("closed");
			expect(coldLiveVoiceScopeMark(entry)).toBe("open");
			manager.notifyBodyMutated();
			expect(coldLiveVoiceScopeMark(entry)).toBe("closed");
			expect(Reflect.get(entry, COLD_LIVE_VOICE_SCOPE)).toBe("closed");
		} finally {
			await manager.close();
		}
	});

	// The branch facts read marks (the rollover requests among them), so a notice that names no entry must drop the
	// marks before the facts are found again: facts found first keep the answer the change replaced.
	it("finds the branch facts after a notice that names no entry as a fresh index does", async () => {
		using dir = TempDir.createSync("@omp-cold-notice-facts-");
		const file = path.join(dir.path(), "session.jsonl");
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "notice-facts",
			timestamp: iso(0),
			cwd: dir.path(),
		};
		const lines: object[] = [header];
		let parentId: string | null = null;
		const add = (fields: { id: string } & Record<string, unknown>): void => {
			lines.push({ ...fields, parentId, timestamp: iso(lines.length) });
			parentId = fields.id;
		};
		add({ type: "message", id: "request", message: { role: "user", content: `request ${BODY}`, timestamp: 1 } });
		add({
			type: "custom_message",
			id: "irc",
			customType: "irc:incoming",
			content: BODY,
			display: true,
			details: { fromParent: false },
		});
		add({ type: "message", id: "keep", message: { role: "user", content: `keep ${BODY}`, timestamp: 2 } });
		add({ type: "compaction", id: "compaction", summary: "summary", firstKeptEntryId: "keep", tokensBefore: 1000 });
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore: true,
		});
		try {
			const entry = manager.getEntries().find(candidate => candidate.id === "irc");
			if (entry?.type !== "custom_message") throw new Error("No custom message");
			expect(isColdEntry(entry)).toBe(true);
			manager.getLoadedBranchFacts();
			Object.defineProperty(entry, "details", {
				value: { fromParent: true },
				writable: true,
				enumerable: true,
				configurable: true,
			});
			manager.notifyBodyMutated();
			const fresh = new SessionEntryIndex();
			fresh.rebuild(manager.getEntries());
			fresh.setLeaf(manager.getLeafId());
			expect(fresh.branchFacts().requests).toContain(fresh.branchView(false).indexOf(entry));
			expect(manager.getLoadedBranchFacts().requests).toEqual(fresh.branchFacts().requests);
		} finally {
			await manager.close();
		}
	});

	// An extension may write, as the session asks, a value whose JSON differs from it: the file and the cold record hold
	// the JSON, so the mark the entry takes as it goes cold again must answer as that record does.
	it("answers a large value written through updateEntryBody as its record does once the entry is cold again", async () => {
		using dir = TempDir.createSync("@omp-cold-mark-record-");
		const file = path.join(dir.path(), "session.jsonl");
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "mark-record",
			timestamp: iso(0),
			cwd: dir.path(),
		};
		const lines: object[] = [header];
		let parentId: string | null = null;
		const add = (fields: { id: string } & Record<string, unknown>): void => {
			lines.push({ ...fields, parentId, timestamp: iso(lines.length) });
			parentId = fields.id;
		};
		add({ type: "message", id: "request", message: { role: "user", content: `request ${BODY}`, timestamp: 1 } });
		add({ type: "custom_message", id: "irc", customType: "irc:incoming", content: BODY, display: true });
		add({ type: "message", id: "keep", message: { role: "user", content: `keep ${BODY}`, timestamp: 2 } });
		add({ type: "compaction", id: "compaction", summary: "summary", firstKeptEntryId: "keep", tokensBefore: 1000 });
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore: true,
		});
		try {
			const entry = manager.getEntries().find(candidate => candidate.id === "irc");
			if (entry?.type !== "custom_message") throw new Error("No custom message");
			expect(isColdEntry(entry)).toBe(true);
			manager.updateEntryBody("irc", target => {
				Object.assign(target, {
					details: { fromParent: true, text: BODY, toJSON: () => ({ fromParent: false, text: BODY }) },
				});
			});
			expect(isColdEntry(entry)).toBe(true);
			const stored = { ...entry };
			expect(isRolloverRequestEntry(stored)).toBe(false);
			expect(isRolloverRequestEntry(entry)).toBe(false);
			expect(isRolloverRequestEntry(copyColdEntry(entry))).toBe(false);
		} finally {
			await manager.close();
		}
	});

	// An extension writes a custom message's turn-opening fields as the session asks, through updateEntryBody: the
	// entry is made whole for the write, and once it is cold again the first read records the new answer as its mark.
	it("answers whether a custom message opens a person's turn after an updateEntryBody write, in both forms", async () => {
		using dir = TempDir.createSync("@omp-cold-opens-turn-");
		const file = path.join(dir.path(), "session.jsonl");
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "opens-turn",
			timestamp: iso(0),
			cwd: dir.path(),
		};
		const lines: object[] = [header];
		let parentId: string | null = null;
		const add = (fields: { id: string } & Record<string, unknown>): void => {
			lines.push({ ...fields, parentId, timestamp: iso(lines.length) });
			parentId = fields.id;
		};
		add({ type: "message", id: "request", message: { role: "user", content: `request ${BODY}`, timestamp: 1 } });
		add({
			type: "custom_message",
			id: "skill",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: BODY,
			display: true,
			attribution: "user",
		});
		add({
			type: "message",
			id: "collab",
			message: {
				role: "custom",
				customType: COLLAB_PROMPT_MESSAGE_TYPE,
				content: BODY,
				display: true,
				attribution: "user",
				timestamp: 2,
			},
		});
		add({ type: "message", id: "keep", message: { role: "user", content: `keep ${BODY}`, timestamp: 3 } });
		add({ type: "compaction", id: "compaction", summary: "summary", firstKeptEntryId: "keep", tokensBefore: 1000 });
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore: true,
		});
		try {
			const entryOf = (id: string): SessionEntry => {
				const entry = manager.getEntries().find(candidate => candidate.id === id);
				if (!entry) throw new Error(`No entry ${id}`);
				return entry;
			};
			for (const id of ["skill", "collab"]) {
				const entry = entryOf(id);
				expect(isColdEntry(entry)).toBe(true);
				expect(Reflect.get(entry, COLD_OPENS_USER_TURN)).toBe(true);
			}
			manager.updateEntryBody("skill", entry => {
				Object.assign(entry, { attribution: "agent" });
			});
			manager.updateEntryBody("collab", entry => {
				if (entry.type !== "message") throw new Error("Expected a message entry");
				Object.assign(entry.message, { customType: "fixture-note" });
			});
			manager.recoolEntries();
			for (const id of ["skill", "collab"]) {
				const entry = entryOf(id);
				expect(isColdEntry(entry)).toBe(true);
				expect(customMessageOpensUserTurn(entry)).toBe(false);
				expect(Reflect.get(entry, COLD_OPENS_USER_TURN)).toBe(false);
			}
		} finally {
			await manager.close();
		}
	});

	for (const seed of SEEDS) {
		it(
			`seed ${seed}`,
			async () => {
				using dir = TempDir.createSync("@omp-cold-equivalence-");
				const run = new Run(seed, dir.path(), agentDir);
				const started = performance.now();
				try {
					await runSeed(run);
				} finally {
					await run.live?.close();
					coverage.seeds++;
					coverage.ms += performance.now() - started;
				}
				if (run.mismatches.length > 0) throw new Error(report(run));
			},
			SEED_TIMEOUT_MS,
		);
	}

	// Without this the generator could stop making some mark, edit or record, and the seeds would pass on nothing.
	it("compares every registry mark, every reducer, resume records and field writes to cold entries", () => {
		console.log(
			`cold-entry equivalence: ${coverage.seeds} seeds, ${coverage.checks} readings, ${Math.round(coverage.ms)} ms; ` +
				`${coverage.coldEntries} cold entries, ${coverage.reducerStates} reducer states, ` +
				`${coverage.records} resume records (${coverage.recordsOmitted} compactions without one)\n` +
				`marks ${JSON.stringify(coverage.marks)}\nsteps ${JSON.stringify(coverage.steps)}\n` +
				`writes ${JSON.stringify(coverage.writes)}\nedits ${JSON.stringify(coverage.edits)}\n` +
				`patches ${JSON.stringify(coverage.patches)}`,
		);
		for (const mark of COLD_ENTRY_MARKS)
			expect(coverage.marks[mark.description ?? String(mark)] ?? 0).toBeGreaterThan(0);
		expect(coverage.reducerStates).toBeGreaterThan(0);
		expect(coverage.records).toBeGreaterThan(0);
		const coldWrites = (field: string) =>
			Object.entries(coverage.writes)
				.filter(([key]) => key.endsWith(`.${field} (cold)`))
				.reduce((sum, [, times]) => sum + times, 0);
		// Not `data`: a mode change or stored prompt goes cold only when its `data` is too large to keep in memory, and a
		// write to a field the record holds makes the entry whole first.
		for (const field of ["timestamp", "isError", "toolName", "customType", "details"]) {
			expect(coldWrites(field)).toBeGreaterThan(0);
		}
	});
});
