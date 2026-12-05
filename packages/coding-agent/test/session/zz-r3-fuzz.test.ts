/**
 * Second independent review of the resume record (round 2): generated sessions.
 *
 * Each seed appends a random sequence of entry kinds with branch switches and compactions between them (on the
 * main line and on side branches). At each compaction it compares the record the session wrote (built on the
 * previous record) with one built from every entry, and real readers over the full session with the same readers
 * over the record's copies plus the entries from the cut on. The kinds and sequences the named cases of
 * resume-record-review2-fable.test.ts already show to differ are left out here, so a failure names a new one.
 *
 * Added for round 3: Hindsight markers (refused ones too) and pending windows, native compactions that keep no
 * entry (with a replay-through entry and turns appended while they ran, and without), side calls just before the
 * first kept entry, replies that read or wrote the prompt cache and warm refreshes after them, eval activity, a
 * custom tool's results under a rule its extension declares, turns cut off mid-way and exits a later build writes,
 * unreadable transfer markers, stored and append-only prompts, longer requests, and the entry kinds of a message
 * relay and a phase tracker (`resume-record-relay-kinds.ts`, with no rule declared); and the readers at open of the
 * inventory those sessions reach ({@link readersAt}, {@link differences}).
 */
import { describe, expect, it } from "bun:test";
import * as nodePath from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { answer, gatewayModelsYml, gatewaySessionOptions, mockGatewayFetch } from "../helpers/anthropic-gateway";

import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { isEvalActivity } from "@oh-my-pi/pi-coding-agent/eval/state";
import { composeRecallQuery, truncateRecallQuery } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import {
	findUnfinishedRecord,
	newestPendingRecord,
	nextRetainWindow,
	persistRetainedThrough,
	persistRetainPending,
	retainedEntryId,
	retainedPosition,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { countUserTurns, extractMessagesFrom, messageEntryAt } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import {
	findConversationRecall,
	findDeliveredRecall,
	findDeliveredRecallChanges,
	findPersistedRecall,
	isRecordedRecall,
	persistRecall,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { observePromptCache } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import {
	checkpointStartedAtFromEntry,
	completedRewindFromEntry,
	isSuccessfulCheckpointEntry,
} from "@oh-my-pi/pi-coding-agent/session/checkpoint-entries";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { getContextNotes } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	describePendingToolCalls,
	hasRestorableTurn,
	readSessionExit,
	sessionExitFollowsLastMessage,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { buildResumeRecord, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { readModelCandidatesEntry } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	conversationTip,
	extractSessionInit,
	hasConversationalHistory,
	SessionEntryIndex,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker, type SessionStatsTrackerHost } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import {
	fullReadSessionReducer,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { promptDigestOfEntry, storedPromptOfEntry } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import {
	createTodoHudStateData,
	getLatestTodoPhasesFromEntries,
	getTodoHudVisibility,
} from "@oh-my-pi/pi-coding-agent/tools/todo";
import { fallbackRestoreReducer, newestOnPathReducer, sequenceReducer } from "./fixture-reducers";
import { relayKinds, relayReads } from "./resume-record-relay-kinds";
import { FENCED, onlyRecordOf, resumedCoreReaders, resumedRead, type ResumedView } from "./resumed-readers";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
/**
 * The time of the writes of `step`: the clock the session stamps its entries with, plus `step` seconds. A ledger time
 * and the entry stamp beside it then come from one clock, as in a live session, and times grow with the step.
 */
const stepTime = (step: number): number => Date.now() + step * 1000;
const UNRULED = "review2.fuzz.unruled";
const UNRULED_MESSAGE = "review2.fuzz.unruled-message";
const KEYED = "review2.fuzz.keyed";
const AGED = "review2.fuzz.aged";
registerCarryRule(KEYED, "newest-on-path", { key: "peer" });
registerCarryRule(AGED, "all", { maxAgeMs: 3 * DAY });
/** A custom tool's results, which its extension carries the newest of. */
const TOOL = "review2.fuzz.tool";
registerCarryRule(TOOL, "newest");
/**
 * Round 3: a tool whose newest result on the path its extension carries, and one whose last three results on the
 * path its extension's reducer keeps.
 */
const TOOL_PATH = "review3.fuzz.tool-path";
registerCarryRule(TOOL_PATH, "newest-on-path");
const TOOL_LAST = "review3.fuzz.tool-last";
const isToolResultOf = (toolName: string) => (entry: SessionEntry) =>
	entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === toolName;
const TOOL_LAST_REDUCER = newestOnPathReducer("review3.fuzz.tool-last", isToolResultOf(TOOL_LAST), 3);
registerCarryRule(TOOL_LAST, "none");
registerSessionReducer(TOOL_LAST_REDUCER);
function seqOf(data: unknown): number[] {
	if (typeof data !== "object" || data === null) return [];
	if ("seq" in data && Array.isArray(data.seq)) return data.seq as number[];
	return "n" in data && typeof data.n === "number" ? [data.n] : [];
}
/** Round 3: sequences whose answer depends on the order of their entries, of every branch and of the path. */
const SEQ = "review3.fuzz.seq";
const SEQ_REDUCER = sequenceReducer("review3.fuzz.seq", SEQ, "file", seqOf);
registerCarryRule(SEQ, "none");
registerSessionReducer(SEQ_REDUCER);
const SEQ_PATH = "review3.fuzz.seq-path";
const SEQ_PATH_REDUCER = sequenceReducer("review3.fuzz.seq-path", SEQ_PATH, "path", seqOf);
registerCarryRule(SEQ_PATH, "none");
registerSessionReducer(SEQ_PATH_REDUCER);
/** An extension's fallback restore walk, through its reducer. */
const FALLBACK_REDUCER = fallbackRestoreReducer("review3.fuzz.fallback", fallbackRestore);
registerSessionReducer(FALLBACK_REDUCER);
/** A message relay's and a phase tracker's kinds, with no rule declared. */
const RELAY = relayKinds("fuzz-relay-");
const BANKS = ["bank-a", "bank-b"];
/** A native Anthropic compaction that summarized every entry: it keeps none (`firstKeptEntryId: ""`). */
const NATIVE_KEPT_NONE = { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } };
/** The model an interrupted turn's abort record names when no reply on the path does. */
const FALLBACK_MODEL = { api: "anthropic-messages" as const, provider: "anthropic", model: "m" };

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** JSON text of `value` with every object's keys in order, so two equal values give one text. */
function stable(value: unknown): string {
	return (
		JSON.stringify(value, (_key, item) =>
			item !== null && typeof item === "object" && !Array.isArray(item)
				? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
				: item,
		) ?? "undefined"
	);
}

/** A seeded generator, so a failing seed reproduces. */
interface Rng {
	next(): number;
	int(n: number): number;
	pick<T>(list: readonly T[]): T;
}

/** mulberry32. */
function seeded(seed: number): Rng {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)]! };
}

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
function assistant(text: string, provider: string, at: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider,
		model: `${provider}-model`,
		usage: usage(10, 0.25),
		stopReason: "stop",
		timestamp: at,
	};
}
function toolResult(toolName: string, details: unknown, at: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${toolName}-${at}`,
		toolName,
		content: [{ type: "text", text: `${toolName} done` }],
		isError: false,
		details,
		timestamp: at,
	};
}

const SCOPES = ["scope-a", "scope-b"];
const RECALL_TEXTS = ["recall one", "recall two", "recall three"];
const DIGESTS = ["d0", "d1", "d2"];

/**
 * Appends one random entry (or switches the branch) to `s`; `step` orders the timestamps. With `hiddenRecalls`,
 * also hidden `memory-recall` messages, each repeating the text of some recall.
 */
function appendRandom(s: SessionManager, r: Rng, step: number, hiddenRecalls: boolean): void {
	const at = stepTime(step);
	const all = s.getEntries();
	switch (r.int(74)) {
		case 0:
		case 1:
		case 2:
			s.appendMessage({ role: "user", content: `request ${step}`, timestamp: at });
			return;
		case 3:
		case 4:
		case 5:
			s.appendMessage(assistant(`answer ${step}`, r.pick(["anthropic", "openai"]), at));
			return;
		case 6:
			s.appendModelChange(r.pick(["anthropic/a", "openai/b", "google/c"]));
			return;
		case 7:
			s.appendModelChange(r.pick(["anthropic/s", "openai/s"]), "smol");
			return;
		case 8:
		case 9:
			s.appendModelChange(r.pick(["openai/f1", "google/f2"]), "fallback", true);
			return;
		case 10:
			s.appendThinkingLevelChange(r.pick(["low", "medium", "high", "xhigh"]));
			return;
		case 11:
			s.appendServiceTierChange({ openai: r.pick(["priority", "flex"]) });
			return;
		case 12:
			s.appendTtsrInjection([`rule-${r.int(5)}`]);
			return;
		case 13:
			s.appendCredentialPin(r.pick(["anthropic", "openai"]), `pin-${step}`);
			return;
		case 14:
			s.appendModeChange("plan");
			return;
		case 15:
			// Plan mode names its plans as `local://` URLs, which an open resolves under the session's local root; no
			// file backs this one, so both opens read no plan.
			s.appendModeChange("none", r.next() < 0.5 ? { approvedPlanFilePath: `local://plan-${step}.md` } : undefined);
			return;
		case 16:
			s.appendModeChange("goal", { goal: { objective: `goal ${step}` } });
			return;
		case 17:
			s.appendMessage(toolResult("todo", { op: "replace", phases: [{ name: `phase ${step}`, tasks: [] }] }, at));
			return;
		case 18:
			s.appendCustomEntry("user_todo_edit", {
				phases: r.next() < 0.3 ? [] : [{ name: `edited ${step}`, tasks: [] }],
			});
			return;
		case 19:
		case 20: {
			const branch = s.getBranch();
			s.appendCustomEntry(
				"todo_hud_state",
				createTodoHudStateData(branch, getLatestTodoPhasesFromEntries(branch), r.pick(["dismissed", "revealed"])),
			);
			return;
		}
		case 21:
			s.appendMessage(toolResult("checkpoint", { startedAt: new Date(at).toISOString() }, at));
			return;
		case 22:
			s.appendCustomMessageEntry("rewind-report", "rewound\nReport:\ndone", false, {
				startedAt: new Date(at - 10).toISOString(),
				rewoundAt: new Date(at).toISOString(),
				report: "done",
			});
			return;
		case 23:
			// The candidates a list gave the requested model, in the shape the reader takes; one in five unreadable,
			// which hides any older list, since the reader reads the newest entry only.
			s.appendCustomEntry(
				"model-candidates",
				r.next() < 0.8
					? {
							role: r.pick(["session:list", "default"]),
							primary: `anthropic/m${r.int(3)}`,
							chain: [`openai/c${step}`],
							...(r.next() < 0.5 && { tail: ["anthropic/t"] }),
						}
					: { selector: `candidates ${step}` },
			);
			return;
		case 24:
			s.appendCustomEntry("provider-fallbacks", r.next() < 0.7 ? { version: 1, fallbacks: [] } : { version: 9 });
			return;
		case 25:
			s.appendCustomEntry("model-cooldown", {
				route: `anthropic/r${r.int(3)}`,
				untilMs: r.next() < 0.5 ? at + 30 * DAY : at - 30 * DAY,
				cause: "rate",
			});
			return;
		case 26:
			s.appendCustomEntry("model_mention", {
				agent: `m${r.int(3)}`,
				selector: `anthropic/h${step}`,
				name: `h ${step}`,
			});
			return;
		case 27:
			s.appendCustomEntry("experimental_context_notes", { version: r.next() < 0.8 ? 1 : 9, text: `notes ${step}` });
			return;
		case 28: {
			const digest = r.pick(DIGESTS);
			s.appendCustomEntry("system-prompt", { digest, blocks: [`prompt ${step}`] });
			s.appendCustomEntry("system-prompt-digest", digest);
			return;
		}
		case 29:
			s.appendCustomEntry("system-prompt-hold", { digest: r.pick(DIGESTS), since: step });
			return;
		case 30:
			s.appendCustomEntry("system-prompt-hold-end", { digest: r.pick(DIGESTS) });
			return;
		case 31:
			if (r.next() < 0.8) persistRecall(s, r.pick(SCOPES), { text: r.pick(RECALL_TEXTS), memories: [] });
			else s.appendCustomEntry("memory_recall", { version: 99, scope: r.pick(SCOPES), text: r.pick(RECALL_TEXTS) });
			return;
		case 32:
			s.appendCustomMessageEntry("memory-recall-changes", `changes ${r.int(4)}`, false, {
				scope: r.pick(SCOPES),
				memories: [],
			});
			return;
		case 33:
			if (hiddenRecalls) s.appendCustomMessageEntry("memory-recall", r.pick(RECALL_TEXTS), false);
			else s.appendCustomEntry(UNRULED, { step });
			return;
		case 34:
			s.appendCustomEntry("session_exit", { reason: "end", kind: "normal", recordedAt: new Date(at).toISOString() });
			return;
		case 35:
			if (r.next() < 0.3) s.appendResetBoundary();
			else s.appendCustomEntry(UNRULED, { step });
			return;
		case 36:
			s.appendCustomMessageEntry(UNRULED_MESSAGE, `unruled ${step}`, true, { step });
			return;
		case 37:
			s.appendCustomEntry(KEYED, { peer: `p${r.int(3)}`, step });
			return;
		case 38:
			s.appendCustomEntry(AGED, { step });
			return;
		case 39:
			s.appendSessionInit({ systemPrompt: [`system ${step}`], task: `task ${step}`, tools: ["read"] });
			return;
		case 40:
			s.appendCustomMessageEntry("session-transfer", "left", true, { kind: "departed", to: `host-${step}` });
			return;
		case 41:
			if (all.length > 0) {
				s.appendModelUsage(
					{
						purpose: "side",
						api: "anthropic-messages",
						provider: "anthropic",
						model: "m",
						usage: usage(5, 0.5),
						stopReason: "stop",
					},
					{ sessionId: s.getSessionId(), parentId: r.pick(all).id },
				);
			}
			return;
		case 42: {
			// A Hindsight retain marker, as a retain writes it: naming the newest message of every branch in file order
			// (its window's last entry), sometimes of a window the bank refused, storing the window's first entry.
			const messages = all.filter(entry => messageEntryAt([entry], 0) !== undefined);
			if (messages.length === 0) return;
			const refused = r.next() < 0.2 ? { refused: true, firstEntryId: messages.at(-2 - r.int(2))?.id } : undefined;
			persistRetainedThrough(s, r.pick(BANKS), messages.at(-1)!.id, at, refused);
			return;
		}
		case 43: {
			// A pending retain window of the newest messages.
			const messages = all.filter(entry => messageEntryAt([entry], 0) !== undefined);
			if (messages.length < 2) return;
			persistRetainPending(s, {
				version: 1,
				scopeCodes: toCodes(r.pick(BANKS)),
				firstEntryCodes: toCodes(messages.at(-2)!.id),
				lastEntryCodes: toCodes(messages.at(-1)!.id),
				transcriptParts: [`window ${step}`],
				documentTime: at,
				sourceTime: at,
				sessionIdCodes: toCodes(s.getSessionId()),
			});
			return;
		}
		case 44: {
			// A reply that read or wrote the prompt cache, sometimes naming the entry's lifetime.
			const reply = assistant(`cached ${step}`, "anthropic", at);
			reply.usage = {
				...reply.usage,
				cacheRead: 50,
				cacheWrite: r.int(2) * 100,
				...(r.next() < 0.5 && { cttl: { ephemeral5m: 100, ephemeral1h: 0 } }),
			};
			s.appendMessage(reply);
			return;
		}
		case 45:
			// A warm refresh of the prompt cache, which hit or missed.
			s.appendModelUsage(
				{
					purpose: "cache-refresh",
					api: "anthropic-messages",
					provider: "anthropic",
					model: "anthropic-model",
					usage: usage(1, 0.0625),
					stopReason: "stop",
					cacheRefresh: { sentAt: at, hit: r.next() < 0.5 },
				},
				{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
			);
			return;
		case 46:
			s.appendMessage(toolResult("eval", { language: "python" }, at));
			return;
		case 47:
			s.appendMessage(toolResult(TOOL, { count: step }, at));
			return;
		case 48:
			// A turn cut off mid-way: a tool call with no result, then an exit that is not normal.
			s.appendMessage({
				...assistant("", "anthropic", at),
				content: [{ type: "toolCall", id: `call-${step}`, name: "bash", arguments: {} }],
				stopReason: "toolUse",
			});
			if (r.next() < 0.5) {
				s.appendCustomEntry("session_exit", {
					reason: "SIGTERM",
					kind: "signal",
					recordedAt: new Date(at).toISOString(),
				});
			}
			return;
		case 49:
			// An exit record a later build writes, which the reader passes over.
			s.appendCustomEntry("session_exit", { reason: "later", kind: "a-kind-a-later-build-writes" });
			return;
		case 50:
			// A transfer marker the reader passes over.
			s.appendCustomMessageEntry("session-transfer", "moved", true, { kind: "arrived", from: `host-${step}` });
			return;
		case 51: {
			// A stored prompt, and an append-only prompt record of the same digest.
			const digest = r.pick(DIGESTS);
			s.appendCustomEntry("system-prompt", {
				digest,
				blocks: [`stored ${step}`],
				toolNames: [],
				xdevNames: [],
				skills: [],
				operatorDigest: "o",
			});
			if (r.next() < 0.5)
				s.appendCustomEntry("system-prompt", { modelKey: "k", digest, blocks: [`append ${step}`] });
			return;
		}
		case 52: {
			// A relay card with its delivery, replay and consumer records.
			const event = `evt-${step}`;
			s.appendCustomMessageEntry(RELAY.message, `relay card ${step}`, true, { event_id: event, card: true });
			if (r.next() < 0.8) s.appendCustomEntry(RELAY.cardDelivered, { event_id: event, at });
			if (r.next() < 0.8) s.appendCustomEntry(RELAY.replayDelivered, { event_id: event, at });
			s.appendCustomEntry(RELAY.consumer, {
				session_id: s.getSessionId(),
				resume: { stream_id: "s", seq: step },
				...(r.next() < 0.2 && { follows: { [`topic-${step}`]: at } }),
			});
			return;
		}
		case 53:
			s.appendCustomEntry(RELAY.handled, { attempt: r.int(2) + 1, message_id: `msg-${r.int(5)}` });
			s.appendCustomEntry(RELAY.receipt, {
				session_id: r.next() < 0.8 ? s.getSessionId() : "another-session",
				message_id: `cmd-${r.int(5)}`,
				attempt: 1,
				state: r.pick(["pending", "spent"]),
			});
			return;
		case 54: {
			const id = `notice-${r.int(4)}`;
			s.appendCustomEntry(
				RELAY.replayNotice,
				r.next() < 0.6 ? { id, content: `notice ${step}` } : { id, handed: true },
			);
			s.appendCustomEntry(
				RELAY.replayState,
				r.next() < 0.8 ? { topics: [`topic-${step}`] } : { topics: "unreadable" },
			);
			return;
		}
		case 55:
			s.appendCustomEntry(
				RELAY.roleClaim,
				r.next() < 0.8 ? { role: r.pick(["architect", null]), session_id: s.getSessionId() } : { role: 7 },
			);
			if (r.next() < 0.3) s.appendCustomEntry(RELAY.managed, { session_id: s.getSessionId() });
			return;
		case 56:
			s.appendCustomEntry(RELAY.phaseStall, {
				state: r.pick(["active", "waiting", "a-state-a-later-build-writes"]),
				count: step,
				reported: false,
			});
			return;
		case 57:
			s.appendMessage({
				role: "user",
				content: `a longer request ${step} ${"about the parser ".repeat(40)}`,
				timestamp: at,
			});
			return;
		case 58:
			s.appendCustomEntry(RELAY.gate, { decision: "allow", reviewedText: `reviewed ${step}` });
			return;
		case 59: {
			// A turn that streams: a reply with two or three tool calls, each with its start marker, and some results.
			const calls = Array.from({ length: 2 + r.int(2) }, (_unused, index) => `batch-${step}-${index}`);
			s.appendMessage({
				...assistant("", "anthropic", at),
				content: calls.map(id => ({ type: "toolCall" as const, id, name: "bash", arguments: { command: id } })),
				stopReason: "toolUse",
			});
			const done = r.int(calls.length + 1);
			calls.forEach((id, index) => {
				if (index > done) return;
				s.appendCustomEntry("tool_execution_start", { toolCallId: id, toolName: "bash" });
				if (index < done) s.appendMessage({ ...toolResult("bash", undefined, at), toolCallId: id });
			});
			return;
		}
		case 60:
			s.appendMessage(toolResult(TOOL_PATH, { count: step }, at));
			return;
		case 61:
			s.appendMessage(toolResult(TOOL_LAST, { count: step }, at));
			return;
		case 62:
			s.appendCustomEntry(SEQ, { n: step });
			return;
		case 63:
			s.appendCustomEntry(SEQ_PATH, { n: step });
			return;
		case 64:
			// `/clear`, which a compaction may follow at once.
			s.appendResetBoundary();
			return;
		case 65:
			// The process is stopped: an exit that is not normal.
			s.appendCustomEntry("session_exit", {
				reason: "SIGTERM",
				kind: "signal",
				recordedAt: new Date(at).toISOString(),
			});
			return;
		case 66:
			// A date and cwd reminder an injector placed: before a user turn or as a developer turn after one, in one of
			// two conversations, some on a conversation's first turn or moved off an earlier anchor, one in ten unreadable.
			s.appendCustomEntry("date-cwd-reminder", {
				conversation: `conversation-${r.int(2)}`,
				turn: `user#${step}`,
				reminder: `Current date: 2026-12-${10 + r.int(3)}. Working directory: /work/${r.pick(["a", "b"])}.`,
				placement: r.next() < 0.1 ? "aside" : r.pick(["prefix", "control"]),
				...(r.next() < 0.3 && { firstTurn: `digest-${r.int(3)}` }),
				...(r.next() < 0.2 && { movedFrom: `user#${step - 1}` }),
			});
			return;
		default:
			// A branch switch: to any entry, on any branch.
			if (all.length > 0) s.branch(r.pick(all).id);
	}
}

/**
 * Before about one compaction in seven, the process was stopped first: an exit recorded after the branch's last turn,
 * so a prompt or tool calls left without an answer are an unfinished turn whose exit was recorded.
 */
function stoppedBefore(s: SessionManager, r: Rng, at: number): void {
	if (r.next() < 0.15) {
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(at).toISOString(),
		});
	}
}

/**
 * Appends a compaction at the leaf; returns its id. Most keep from one of the last entries of the path, or, for a
 * rollover, from a new request; some are native compactions that summarise every message and keep no entry, with a
 * replay-through entry and the turns appended while they ran or without; some follow a side call made just before
 * their first kept entry; some follow a stop ({@link stoppedBefore}).
 */
function compact(s: SessionManager, r: Rng, step: number): string {
	const at = stepTime(step);
	const roll = r.next();
	if (roll < 0.3) {
		if (r.next() < 0.15) s.appendResetBoundary();
		// The replay-through entry is the leaf the speculative compaction was armed at: any entry near the leaf.
		const branch = s.getBranch();
		const messages = r.next() < 0.5 ? branch.filter(entry => entry.type === "message") : branch;
		const through =
			r.next() < 0.6 && messages.length >= 2 ? messages.at(-1 - r.int(Math.min(3, messages.length)))!.id : undefined;
		stoppedBefore(s, r, at);
		return s.appendCompaction(`native ${step}`, undefined, "", 100, {
			preserveData: NATIVE_KEPT_NONE,
			...(through && { providerReplayThroughEntryId: through }),
		});
	}
	if (roll < 0.4 && s.getLeafId() !== null) {
		s.appendModelUsage(
			{
				purpose: "side",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: usage(7, 0.5),
				stopReason: "stop",
			},
			{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
		);
	}
	if (r.next() < 0.1) s.appendResetBoundary();
	const kept = s.appendMessage({ role: "user", content: `kept ${step}`, timestamp: at });
	const path = s.getBranch();
	const from = path[Math.max(0, path.length - 1 - r.int(4))]!;
	// A rollover takes the request before its kept entries; any other keeps from a message or any entry near the leaf.
	const rollover = r.next() < 0.2;
	stoppedBefore(s, r, at);
	return s.appendCompaction(`summary ${step}`, undefined, rollover ? kept : from.id, 100, {
		details: rollover ? { kind: "experimental-context-rollover" } : undefined,
	});
}

/** The record of `compaction` built from every entry before it, with no previous record to build on. */
function builtAnew(session: SessionManager, compaction: CompactionEntry): ResumeRecord | undefined {
	const all = session.getEntries();
	const before = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(before.map(entry => [entry.id, entry]));
	return buildResumeRecord({
		sessionId: session.getSessionId(),
		entries: before,
		path: session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		copy: clone,
	});
}

/**
 * The parts of a record a rebuild must reproduce: the count, the id set's size and the copies. The reducers' states
 * are not among them: a state may hold its build time, and one built on the previous record may hold less than one
 * built from every entry. Their answers from both records are compared with the readers at every compaction of these
 * generators (`session-reducers-compare.test.ts`).
 */
function comparable(record: ResumeRecord | undefined) {
	if (!record) return undefined;
	return {
		entryCount: record.entryCount,
		idCount: record.ids?.filters.reduce((total, filter) => total + filter.count, 0),
		carried: record.carried.map(carried => `${carried.entry.id}:${carried.entry.type}:${carried.onPath}`),
	};
}

const isCustom = (customType: string) => (entry: SessionEntry) =>
	(entry.type === "custom" || entry.type === "custom_message") && entry.customType === customType;
const idsOf = (entries: readonly SessionEntry[]) => entries.map(entry => entry.id);
/** A field of a `custom` entry's data; undefined for any other entry. */
function dataField(entry: SessionEntry, field: string): unknown {
	const data: unknown = entry.type === "custom" ? entry.data : undefined;
	return typeof data === "object" && data !== null && field in data
		? (data as Record<string, unknown>)[field]
		: undefined;
}

/** An extension's fallback restore walk (`newestModelChange`), by entry id. */
function fallbackRestore(branch: readonly SessionEntry[]) {
	const changeBefore = (end: number) => {
		for (let index = Math.min(end, branch.length) - 1; index >= 0; index--) {
			if (branch[index]!.type === "model_change") return index;
		}
		return -1;
	};
	const levelBefore = (end: number) => {
		for (let index = Math.min(end, branch.length) - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type !== "thinking_level_change") continue;
			const level = entry.configured ?? entry.thinkingLevel;
			return typeof level === "string" && level !== "" ? level : undefined;
		}
		return "auto";
	};
	const at = changeBefore(branch.length);
	if (at < 0) return undefined;
	let start = at;
	for (let index = changeBefore(at); index >= 0; index = changeBefore(index)) {
		const entry = branch[index]!;
		if (entry.type !== "model_change" || entry.role !== "fallback" || entry.resolvedModelIsFallback !== true) break;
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

/** `SessionTools.#recordedHold`'s fold, as resume-record.test.ts replays it. */
function recordedHoldSince(branch: readonly SessionEntry[], entries: readonly SessionEntry[], digest: string) {
	const other = branch.findLastIndex(entry => {
		const recorded = promptDigestOfEntry(entry);
		return recorded !== null && recorded !== digest;
	});
	let since: number | undefined;
	for (let index = other < 0 ? 0 : entries.indexOf(branch[other]!) + 1; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		const data = entry.data as { digest?: string; since?: number } | undefined;
		if (entry.customType === "system-prompt-hold-end" && data?.digest === digest) since = undefined;
		else if (entry.customType === "system-prompt-hold" && data?.digest === digest && typeof data.since === "number") {
			since = Math.min(data.since, since ?? data.since);
		}
	}
	return since;
}

/** What a full read and a resume both know beside the entries: the session, the cards a request holds, the banks. */
interface ReadContext {
	readonly sessionId: string;
	/** The events of the relay cards on the path from the cut on, whose delivery times the first request reads. */
	readonly events: readonly string[];
	/** The Hindsight banks a full read finds a position for, whose next retain window is compared. */
	readonly retainBanks: readonly string[];
}

const isAssistantEntry = (entry: SessionEntry) => entry.type === "message" && entry.message.role === "assistant";

/** The recall query a memory backend builds before a prompt (`composeRecallQuery`, `truncateRecallQuery`). */
function recallQuery(latest: string, messages: { role: string; content: string }[]): string {
	return truncateRecallQuery(composeRecallQuery(latest, messages, 3), latest, 4000);
}

/** What the readers at open give over a path and the session's entries. */
function readersAt(path: readonly SessionEntry[], entries: readonly SessionEntry[], read: ReadContext) {
	const linked = path.map((entry, index) => ({ ...entry, parentId: index ? path[index - 1]!.id : null }));
	const context = buildSessionContext(linked, linked.at(-1)!.id);
	const phases = getLatestTodoPhasesFromEntries([...path]);
	const abort = (assumeExit: boolean) => {
		const message = createInterruptedTurnAbortMessage(path, FALLBACK_MODEL, { assumeExit });
		return message && { ...message, timestamp: assumeExit ? 0 : message.timestamp };
	};
	const storedPrompts = new Map<string, unknown>();
	for (const entry of path) {
		const stored = storedPromptOfEntry(entry);
		if (stored) storedPrompts.set(stored.digest, stored);
	}
	const history = extractMessagesFrom(entries, 0);
	const lastUser = history.findLast(message => message.role === "user");
	return {
		context: {
			messages: context.messages.map(
				message => `${message.role}:${JSON.stringify("content" in message ? message.content : "")}`,
			),
			models: context.models,
			thinkingLevel: context.thinkingLevel,
			serviceTier: context.serviceTier,
			mode: context.mode,
			modeData: context.modeData,
			ttsr: [...context.injectedTtsrRules].sort(),
		},
		phases,
		hud: getTodoHudVisibility([...path], phases),
		candidates: readModelCandidatesEntry(path),
		recalls: SCOPES.map(scope => [
			findPersistedRecall({ getBranch: () => [...path] }, scope),
			findConversationRecall(path, () => scope),
			findDeliveredRecall(path, () => scope),
			findDeliveredRecallChanges(path, () => scope),
		]),
		recordedRecalls: RECALL_TEXTS.map(text => isRecordedRecall(path, text)),
		notes: getContextNotes(path),
		mentions: readModelMentions(path),
		fallback: fallbackRestore(path),
		exit: path.map(readSessionExit).findLast(exit => exit),
		interrupted: {
			restorable: hasRestorableTurn(path),
			abort: abort(false),
			restoreAbort: abort(true),
			exitFollows: sessionExitFollowsLastMessage(path),
		},
		interruptedResults: createInterruptedToolResults(path).map(message => message.toolCallId),
		pendingCalls: describePendingToolCalls(path),
		userTurns: countUserTurns({ getEntries: () => [...entries] }),
		toolPath: path.findLast(
			entry =>
				entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === TOOL_PATH,
		)?.id,
		toolLast: idsOf(
			path.filter(
				entry =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === TOOL_LAST,
			),
		).slice(-3),
		seq: entries.filter(isCustom(SEQ)).flatMap(entry => seqOf(entry.type === "custom" ? entry.data : undefined)),
		seqPath: path
			.filter(isCustom(SEQ_PATH))
			.flatMap(entry => seqOf(entry.type === "custom" ? entry.data : undefined)),
		tip: conversationTip(entries, path)?.id,
		conversationalHistory: hasConversationalHistory(entries),
		exitRecordWritten: entries.some(isAssistantEntry),
		explicitMode: entries.some(entry => entry.type === "mode_change"),
		evalHistory: path.some(entry => entry.type === "message" && isEvalActivity(entry.message)),
		promptCache: observePromptCache(path),
		tokens: new SessionStatsTracker({
			agent: { state: { messages: [] } },
			sessionManager: {
				readReducer: (reducer: SessionReducer<unknown, unknown, undefined>) =>
					fullReadSessionReducer(reducer, entries, path, Date.now(), undefined),
			},
		} as unknown as SessionStatsTrackerHost).getTokenTotals(),
		// `#storedPrompt` looks a prompt up by its digest.
		storedPrompts: [...storedPrompts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		hindsight: BANKS.map(bank => ({
			retained: retainedEntryId(entries, bank),
			unfinished: findUnfinishedRecord(entries, bank)?.data,
			pending: newestPendingRecord(entries, bank),
			window: read.retainBanks.includes(bank)
				? nextRetainWindow(entries, bank, { everyNTurns: 3, overlapTurns: 2 })?.messages.map(
						message => `${message.role}:${message.content}`,
					)
				: null,
		})),
		recallQuery: [
			recallQuery("the next prompt", [...history, { role: "user", content: "the next prompt" }]),
			lastUser ? recallQuery(lastUser.content, history) : null,
		],
		tool: entries.findLast(
			entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === TOOL,
		)?.id,
		relay: relayReads(RELAY, entries, path, NOW, read.sessionId, read.events),
		keyed: Object.fromEntries(path.filter(isCustom(KEYED)).map(entry => [dataField(entry, "peer"), entry.id])),
		unruledOnPath: idsOf(path.filter(entry => isCustom(UNRULED)(entry) || isCustom(UNRULED_MESSAGE)(entry))),
		holds: DIGESTS.map(digest => recordedHoldSince(path, entries, digest)),
		init: extractSessionInit(entries),
		transfer: lastSessionTransfer(entries),
		fallbacks: entries.findLast(entry => isCustom("provider-fallbacks")(entry) && dataField(entry, "version") === 1)
			?.id,
		cooling: idsOf(
			entries.filter(entry => isCustom("model-cooldown")(entry) && Number(dataField(entry, "untilMs")) > NOW),
		),
		unruled: idsOf(entries.filter(entry => isCustom(UNRULED)(entry) || isCustom(UNRULED_MESSAGE)(entry))),
		aged: idsOf(entries.filter(isCustom(AGED))),
	};
}

/** `SessionManager.getCredentialPins` over `path`, from `seed` (a resume's, from the record's `pinLastUsedAt`). */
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

function runningMessageCounts(entries: readonly SessionEntry[], from = 0): number[] {
	let count = from;
	return entries.map(entry => (entry.type === "message" ? ++count : count));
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

function usageOf(entries: readonly SessionEntry[]) {
	const index = new SessionEntryIndex();
	for (const entry of entries) index.insert(entry);
	return index.usageSnapshot();
}

/** The keys of `readersAt` whose readers read kinds their extensions' carry rules copy into the record. */
const COPIED_KEYS = ["toolPath", "tool", "relay", "keyed", "unruledOnPath", "unruled", "aged"];
/** Reads that the record could not serve (the typed error), by `readersAt` key, over the generated sessions. */
const fenceHits = new Map<string, number>();

/** The readers that read the record's derived state in round 4, over a full read: totals, count, pins, checkpoint. */
function derivedAt(path: readonly SessionEntry[], entries: readonly SessionEntry[]) {
	return {
		usage: usageOf(entries),
		compactionCount: entries.filter(entry => entry.type === "compaction").length,
		pins: [...credentialPins(path)],
		checkpoint: checkpointState(path, runningMessageCounts(path)),
	};
}

/**
 * The differences between a full read and a resume from `compactionId`'s record, as lines; none when they agree. A
 * resume reads each core reader from its reducer (the record's state plus the entries from the cut on), each
 * extension reader whose kinds the record copies from the copies plus those entries, and each extension reader with a
 * reducer from that reducer. A read the record cannot serve throws the typed error: it is counted, not compared.
 */
function differences(s: SessionManager, compactionId: string): string[] {
	const all = s.getEntries();
	const path = s.getBranch();
	const index = path.findIndex(entry => entry.id === compactionId);
	const compaction = path[index] as CompactionEntry;
	const record = readResumeRecord(compaction, s.getSessionId());
	if (!record) return [`no record on ${compactionId}`];
	const pathCut = compactionKeptStart(path, compaction, index);
	const fileCut = pathCut < path.length ? all.indexOf(path[pathCut]!) : all.length;
	const resumed = [...record.carried.map(carried => carried.entry), ...all.slice(fileCut)];
	const resumedPath = [
		...record.carried.filter(carried => carried.onPath).map(carried => carried.entry),
		...path.slice(pathCut),
	];
	const tail = onlyRecordOf(all.slice(fileCut), compactionId);
	const byId = new Map(tail.map(entry => [entry.id, entry]));
	const view: ResumedView = {
		tail,
		tailPath: path.slice(pathCut).map(entry => byId.get(entry.id)!),
		record,
		now: Date.now(),
	};
	const read: ReadContext = {
		sessionId: s.getSessionId(),
		events: path.slice(pathCut).flatMap(entry => {
			const event =
				entry.type === "custom_message" && entry.customType === RELAY.message && dataField(entry, "event_id");
			return typeof event === "string" ? [event] : [];
		}),
		retainBanks: BANKS.filter(bank => {
			const position = retainedPosition(all, bank);
			return position.index !== -1 || position.start;
		}),
	};
	const full: Record<string, unknown> = { ...readersAt(path, all, read), ...derivedAt(path, all) };
	const copied = readersAt(resumedPath, resumed, read) as Record<string, unknown>;
	const partial: Record<string, unknown> = {
		...resumedCoreReaders(view, read, {
			scopes: SCOPES,
			recallTexts: RECALL_TEXTS,
			digests: DIGESTS,
			banks: BANKS,
			fallbackModel: FALLBACK_MODEL,
			cooldownNow: NOW,
		}),
		...Object.fromEntries(COPIED_KEYS.map(key => [key, copied[key]])),
		toolLast: resumedRead(view, TOOL_LAST_REDUCER, undefined),
		seq: resumedRead(view, SEQ_REDUCER, undefined),
		seqPath: resumedRead(view, SEQ_PATH_REDUCER, undefined),
		fallback: resumedRead(view, FALLBACK_REDUCER, undefined),
	};
	const found: string[] = [];
	for (const key of Object.keys(full)) {
		if (!(key in partial)) {
			found.push(`${key}: no resumed reader`);
			continue;
		}
		if (partial[key] === FENCED) {
			fenceHits.set(key, (fenceHits.get(key) ?? 0) + 1);
			continue;
		}
		const a = stable(full[key]);
		const b = stable(partial[key]);
		if (a !== b) found.push(`${key}: full ${a.slice(0, 400)} | resumed ${b.slice(0, 400)}`);
	}
	if (record.entryCount !== fileCut) found.push(`entryCount ${record.entryCount} != ${fileCut}`);
	return found;
}

/**
 * What differs over `seeds` generated sessions, as lines (at most 12): at each compaction, the record the session
 * wrote against one built from every entry, and the readers over a full read against a resume from that record;
 * at the end, the readers again for every compaction still on the leaf's path.
 */
function generatedDifferences(seeds: number, hiddenRecalls: boolean): string[] {
	const failures: string[] = [];
	for (let seed = 1; seed <= seeds; seed++) {
		const r = seeded(seed);
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/a");
		const compactions: string[] = [];
		for (let step = 1; step <= 90; step++) {
			if (step % 15 === 0 || r.int(30) === 0) {
				const id = compact(s, r, step);
				compactions.push(id);
				const compaction = s.getEntry(id) as CompactionEntry;
				const composed = comparable(compaction.resume);
				const anew = comparable(builtAnew(s, compaction));
				if (stable(composed) !== stable(anew)) {
					const onlyAnew = anew?.carried.filter(item => !composed?.carried.includes(item));
					const onlyComposed = composed?.carried.filter(item => !anew?.carried.includes(item));
					failures.push(
						`seed ${seed} step ${step}: built on the previous record, the record lacks ${stable(onlyAnew)} ` +
							`and adds ${stable(onlyComposed)} against one built from every entry`,
					);
				}
				for (const line of differences(s, id)) failures.push(`seed ${seed} step ${step}: ${line}`);
			} else {
				appendRandom(s, r, step, hiddenRecalls);
			}
		}
		// The tail grew, and the leaf may have moved: every compaction still on the leaf's path whose cut no later
		// compaction's cut lies before (a context build reads the newest compaction too, so a resume starts no later
		// than its cut: `coldCutPathIndex`).
		const path = s.getBranch();
		const cuts = path.flatMap((entry, index) =>
			entry.type === "compaction" ? [{ id: entry.id, cut: compactionKeptStart(path, entry, index) }] : [],
		);
		cuts.forEach(({ id, cut }, at) => {
			if (cuts.slice(at + 1).some(later => later.cut < cut)) return;
			// The usage window is the newest compaction's, whatever compaction a context build starts from
			// (`forEachActiveModelUsage`): its side calls are in the newest compaction's record.
			const newest = at === cuts.length - 1;
			for (const line of differences(s, id)) {
				failures.push(`seed ${seed} end, compaction ${id}${newest ? "" : " (older)"}: ${line}`);
			}
		});
	}
	return failures;
}

/** The failures by the reader that differs (the word before the first colon after the seed), with one example each. */
function byReader(failures: readonly string[]): string[] {
	const groups = new Map<string, { count: number; seeds: Set<string>; example: string }>();
	for (const line of failures) {
		const match = /^(seed \d+) [^:]*: ([A-Za-z.]+|built on the previous record|no record)/.exec(line);
		const key = match ? match[2]! : line.slice(0, 40);
		const group = groups.get(key) ?? { count: 0, seeds: new Set<string>(), example: line };
		group.count++;
		if (match) group.seeds.add(match[1]!);
		groups.set(key, group);
	}
	return [...groups].map(
		([key, group]) =>
			`${key}: ${group.count} differences in ${group.seeds.size} sessions, e.g. ${group.example.slice(0, 700)}`,
	);
}

describe("resume record, round 3 review: generated sessions with new sequences", () => {
	it("gives each reader what a full read gives, 400 seeds", () => {
		expect(byReader(generatedDifferences(400, false))).toEqual([]);
		console.log(`reads the record could not serve, by reader: ${JSON.stringify(Object.fromEntries(fenceHits))}`);
	}, 300_000);

	it("does so too with hidden memory-recall messages, 400 seeds", () => {
		expect(byReader(generatedDifferences(400, true))).toEqual([]);
		console.log(`reads the record could not serve, by reader: ${JSON.stringify(Object.fromEntries(fenceHits))}`);
	}, 300_000);
});

describe("debug", () => {
	it("seed 374 seq", () => {
		const seed = 374;
		const r = seeded(seed);
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/a");
		for (let step = 1; step <= 40; step++) {
			if (step % 15 === 0 || r.int(30) === 0) {
				const id = compact(s, r, step);
				const c = s.getEntry(id) as CompactionEntry;
				const all = s.getEntries();
				const path = s.getBranch();
				const onPath = new Set(path.map(e => e.id));
				console.log(
					`step ${step} compaction ${id} firstKept=${JSON.stringify(c.firstKeptEntryId)} through=${c.providerReplayThroughEntryId}`,
				);
				console.log(
					"  SEQ entries:",
					all
						.filter(isCustom(SEQ))
						.map(
							e =>
								`${e.id}@${all.indexOf(e)}:${onPath.has(e.id) ? "path" : "off"}:${JSON.stringify(e.type === "custom" ? e.data : 0)}`,
						)
						.join(" "),
				);
				console.log(
					"  carried SEQ:",
					c.resume?.carried
						.filter(i => isCustom(SEQ)(i.entry))
						.map(i => `${i.entry.id}:${i.onPath}:${JSON.stringify(i.entry.type === "custom" ? i.entry.data : 0)}`)
						.join(" "),
				);
				const cut = compactionKeptStart(path, c, path.indexOf(c));
				console.log(
					"  cut path index",
					cut,
					"file index",
					cut < path.length ? all.indexOf(path[cut]!) : all.length,
					"compaction file index",
					all.indexOf(c),
				);
				console.log(
					"  diffs:",
					differences(s, id).filter(l => l.startsWith("seq")),
				);
			} else {
				appendRandom(s, r, step, false);
			}
		}
	});
});

/** Writes `session` whole, and as the record of `compactionId` plus the entries from its cut on, under `root`. */
async function writeOpenFiles(root: string, session: SessionManager, compactionId: string) {
	const entries = session.getEntries();
	const branch = session.getBranch();
	const index = branch.findIndex(entry => entry.id === compactionId);
	const compaction = branch[index] as CompactionEntry;
	const record = readResumeRecord(compaction, session.getSessionId());
	if (!record) return undefined;
	const pathCut = compactionKeptStart(branch, compaction, index);
	const fileCut = pathCut < branch.length ? entries.indexOf(branch[pathCut]!) : entries.length;
	const lines = (list: readonly object[]) =>
		[session.getHeader(), ...list].map(entry => `${JSON.stringify(entry)}\n`).join("");
	const carried: SessionEntry[] = [];
	let lastOnPath: string | null = null;
	for (const item of record.carried) {
		carried.push(item.onPath ? { ...item.entry, parentId: lastOnPath } : item.entry);
		if (item.onPath) lastOnPath = item.entry.id;
	}
	const cutId = branch[pathCut]!.id;
	const tail = entries.slice(fileCut).map(entry => (entry.id === cutId ? { ...entry, parentId: lastOnPath } : entry));
	const full = nodePath.join(root, "full", "session.jsonl");
	const partial = nodePath.join(root, "partial", "session.jsonl");
	await Bun.write(full, lines(entries));
	await Bun.write(partial, lines([...carried, ...tail]));
	return { full, partial };
}

/** One process on `sessionFile` through sdk.ts: the entries its open appends, and the first request of a prompt. */
async function openAndPrompt(tempDir: TempDir, sessionFile: string) {
	// Only the first request is compared. A session whose newest mode is goal mode goes on with the goal after the
	// prompt, request after request, as the gateway's answers never complete it: the run is stopped at the second.
	let stop: (() => unknown) | undefined;
	const { requests, restore } = mockGatewayFetch(turn => {
		if (turn > 1) stop?.();
		return answer(turn);
	});
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const model = modelRegistry.find("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
	const sessionManager = await SessionManager.open(sessionFile);
	const before = sessionManager.getEntries().length;
	const { session } = await createAgentSession({
		...gatewaySessionOptions(tempDir),
		sessionManager,
		authStorage,
		modelRegistry,
		settings: Settings.isolated({ "compaction.enabled": false }),
		model,
		toolNames: ["read"],
		contextFiles: [],
		skills: [],
	});
	try {
		const appended = sessionManager
			.getEntries()
			.slice(before)
			.map(entry =>
				stable({ ...entry, id: undefined, parentId: undefined, timestamp: undefined, runtime: undefined }).replace(
					/"timestamp":\d+/g,
					'"timestamp":0',
				),
			);
		stop = () => session.abort();
		await session.prompt("what now?");
		return { appended, messages: stable(requests[0]?.messages), system: stable(requests[0]?.system) };
	} finally {
		await session.dispose();
		authStorage.close();
		restore();
	}
}

describe("e2e", () => {
	it("opens generated sessions through sdk.ts whole and from the newest record on the leaf's path", async () => {
		const first = Number(process.env.R3_FIRST ?? 1);
		const last = Number(process.env.R3_LAST ?? 40);
		const found: string[] = [];
		let compared = 0;
		for (let seed = first; seed <= last; seed++) {
			using tempDir = TempDir.createSync("@r3-e2e-fuzz-");
			await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
			const r = seeded(seed);
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-opus-5-5");
			let newest: string | undefined;
			for (let step = 1; step <= 60; step++) {
				if (step % 15 === 0 || r.int(30) === 0) newest = compact(s, r, step);
				else appendRandom(s, r, step, seed % 2 === 0);
			}
			const path = s.getBranch();
			const onPath = path.findLast(entry => entry.type === "compaction");
			if (!onPath || !newest) continue;
			const files = await writeOpenFiles(tempDir.path(), s, onPath.id);
			if (!files) continue;
			let whole: Awaited<ReturnType<typeof openAndPrompt>>;
			let resumed: Awaited<ReturnType<typeof openAndPrompt>>;
			try {
				whole = await openAndPrompt(tempDir, files.full);
			} catch (error) {
				found.push(`seed ${seed}: full open failed: ${String(error).slice(0, 300)}`);
				continue;
			}
			try {
				resumed = await openAndPrompt(tempDir, files.partial);
			} catch (error) {
				found.push(`seed ${seed}: partial open failed: ${String(error).slice(0, 300)}`);
				continue;
			}
			compared++;
			if (stable(whole.appended) !== stable(resumed.appended)) {
				found.push(
					`seed ${seed}: appended at open: full ${stable(whole.appended).slice(0, 500)} | resumed ${stable(resumed.appended).slice(0, 500)}`,
				);
			}
			if (whole.messages !== resumed.messages) {
				let at = 0;
				while (at < whole.messages.length && whole.messages[at] === resumed.messages[at]) at++;
				found.push(
					`seed ${seed}: first request messages differ at ${at}: full …${whole.messages.slice(Math.max(0, at - 80), at + 300)} | resumed …${resumed.messages.slice(Math.max(0, at - 80), at + 300)}`,
				);
			}
			if (whole.system !== resumed.system) found.push(`seed ${seed}: first request system differs`);
		}
		console.log(`compared ${compared} sessions (seeds ${first}-${last})`);
		expect(found).toEqual([]);
	}, 1_200_000);
});

export { appendRandom, compact, seeded };
