/**
 * Protocol handler for history:// URLs.
 *
 * Exposes agent transcripts as concise markdown, every turn on the branch
 * included however often the context was compacted. Live refs render from the
 * session's in-memory entries; parked refs (session disposed, sessionFile
 * retained) load read-only from the JSONL session file — no writer, no lock.
 *
 * Agents that are no longer in the `AgentRegistry` — one-shot helpers
 * unregistered after `finalizeSubagentLifecycle` (`keepAlive: false`, e.g. the
 * `eval` `agent()` bridge), agents released via the Agent Hub / vibe kill, or
 * any agent after a session resume — remain reachable: `resolve`, `complete`,
 * and the index all fall back to scanning artifacts dirs for `<id>.jsonl`,
 * mirroring how `agent://` reads `.md` outputs straight off disk.
 *
 * URL forms:
 * - history:// - Index of all registry + on-disk agents (id, status, kind, last activity)
 * - history://<agentId> - Transcript of that agent (`session/transcript-view.ts`):
 *   complete by default; `?detail=`, `?budget=`, `?turns=` compact or narrow it
 * - history://current/full - Full, caller-bound current branch history (experimental);
 *   bare history://current reads the same unless an agent is named `current`. With
 *   `?detail=`, `?budget=` or `?turns=` either reads as a `history://<id>` transcript.
 * - history://current/archive - Text of the tool calls and results the caller's
 *   SnapCompact archive covers: after the latest reset, before the archiving
 *   compaction's first kept entry. Not gated on experimental context management.
 * - history://current/queued/<index id> - The queued messages one request left out
 *   (session/queued-delivery.ts), whole and in order, each under a header line with its
 *   sender, kind, time and entry id. The request's digest names the URL. Not gated either.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { isRecord } from "@oh-my-pi/pi-utils";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "../session/provider-refusal";
import { readerIncludesThinking, textWithoutThinking } from "@oh-my-pi/snapcompact";
import type { AgentRef, AgentRegistryApi } from "../registry/agent-registry";
import { type AgentSessionHandle, isAgentViewSession } from "../session/agent-session-handle";
import { AgentRegistry } from "../registry/agent-registry";
import {
	ensurePersistedRoster,
	hasTreeTranscript,
	registerRootChildTranscript,
	requirePersistedRoster,
	resolveRosterRoot,
	sessionFileBelongsToRoot,
} from "../registry/persisted-agents";
import { isSubagentToolSession } from "../irc/messaging";
import { untilSignalled } from "../session/shared-transcript-reads";
import { runSlicedWorkWhile } from "../utils/sliced-work";
import { persistedVibeChildIds } from "../vibe/lifecycle";
import {
	renderTranscriptMessages,
	renderTranscriptMessagesWork,
	TRANSCRIPT_KINDS,
	TRANSCRIPT_LEVELS,
	type TranscriptDetail,
	type TranscriptDetails,
	type TranscriptKind,
	type TranscriptViewOptions,
} from "../session/transcript-view";
import {
	bashExecutionToText,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	pythonExecutionToText,
	type BashExecutionMessage,
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	type CustomMessage,
	type FileMentionMessage,
	type HookMessage,
	type PythonExecutionMessage,
} from "../session/messages";
import { customMessageEntryMessage } from "../session/transcript/transcript-entry";
import { loadSessionTranscriptReadOnly } from "../session/session-loader";
import type { SessionEntry } from "../session/session-entries";
import { readColdTransiently } from "../session/cold-store";
import { escapeHarnessTags } from "../session/harness-tags";
import type { SessionStorage } from "../session/session-storage";
import historyPromptDoc from "../prompts/internal-urls/history.md" with { type: "text" };
import {
	artifactsDirsFromRegistry,
	callerTranscriptStorage,
	isTranscriptRefInScope,
	sessionFilesFromDisk,
	transcriptFiles,
} from "./registry-helpers";
import { type SnapcompactArchiveSpan, snapcompactArchiveItems, snapcompactArchiveSpan } from "./snapcompact-archive";
import { QUEUED_INDEX_CUSTOM_TYPE, renderQueuedDocument } from "../session/queued-delivery";
import { ownedSessionJournal } from "../tools/context-notes";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	UrlCompletion,
} from "./types";

/**
 * On-disk transcript ids for `complete()`, keyed by the scanned dir set.
 * Completion runs per keystroke and the scan is recursive, so a short reuse
 * window replaces a full rescan on every key.
 */
const completionDiskIds = new LRUCache<string, Promise<string[]>>({ max: 8, ttl: 2000 });

function diskIdsForCompletion(): Promise<string[]> {
	const key = artifactsDirsFromRegistry({ diskTranscriptsOnly: true }).join("\0");
	const cached = completionDiskIds.get(key);
	if (cached) return cached;
	const ids = sessionFilesFromDisk().then(files => [...files.keys()]);
	completionDiskIds.set(key, ids);
	ids.catch(() => completionDiskIds.delete(key));
	return ids;
}

/**
 * Detail of a bare `history://<id>`: user and assistant text whole, calls one
 * line each, thinking and results left out.
 */
const COMPLETE_DETAIL: TranscriptDetails = {
	user: "full",
	assistant: "full",
	thinking: "omit",
	call: "normal",
	result: "omit",
};
type HistoryDetail = Partial<Record<TranscriptKind, TranscriptDetail | "auto">>;

/** Compact visible text and calls without introducing hidden record kinds. */
const COMPACT_DETAIL: HistoryDetail = { thinking: "omit", result: "omit" };

/** Smallest `?budget=`, as for `archive.transcript`. */
const MIN_BUDGET = 500;

/** The query options of `history://<id>`, which `history://current` takes too. */
const HISTORY_QUERY_OPTIONS = ["detail", "budget", "turns"];

/**
 * Transcript view options of a `history://<id>` URL. Bare, the view is
 * {@link COMPLETE_DETAIL} without a budget, so `grep` and line selectors see
 * every turn. `?detail=` (`brief`, `user:full,call:brief`, or `brief,user:full`), `?budget=`
 * (characters; kinds left to `auto` compact until it fits), and `?turns=`
 * (`-1`, `3,5`) work as in `archive.transcript`.
 * @throws {Error} when a parameter is malformed.
 */
function historyViewOptions(
	url: InternalUrl,
	title: string,
	reader?: Model | null,
): TranscriptViewOptions & { detail: HistoryDetail } {
	const detail = url.searchParams.get("detail");
	const budget = url.searchParams.get("budget");
	const turns = url.searchParams.get("turns");
	const defaults = budget === null ? COMPLETE_DETAIL : COMPACT_DETAIL;
	const requested = detail === null ? defaults : parseDetail(detail, defaults);
	return {
		budget: budget === null ? Number.POSITIVE_INFINITY : parseBudget(budget),
		detail:
			requested.thinking !== "omit" && reader !== undefined && (!reader || !readerIncludesThinking(reader))
				? { ...requested, thinking: "omit" }
				: requested,
		turns: turns === null ? undefined : parseTurns(turns),
		window: undefined,
		title,
	};
}

/**
 * A global level controls visible records; thinking requires a per-kind request.
 * `kind:level` pairs override the global level, else `defaults`.
 */
function parseDetail(text: string, defaults: HistoryDetail): HistoryDetail {
	let global: HistoryDetail | undefined;
	const pairs: string[] = [];
	for (const part of text.split(",")) {
		if (part.includes(":")) {
			pairs.push(part);
			continue;
		}
		const all = TRANSCRIPT_LEVELS.find(level => level === part);
		if (!all || global) throw detailError(text);
		global =
			all === "auto" ? COMPACT_DETAIL : { user: all, assistant: all, thinking: "omit", call: all, result: all };
	}
	const request = { ...(global ?? defaults) };
	for (const pair of pairs) {
		const [name, value] = pair.split(":");
		const kind = TRANSCRIPT_KINDS.find(candidate => candidate === name);
		const level = TRANSCRIPT_LEVELS.find(candidate => candidate === value);
		if (!kind || !level) throw detailError(text);
		request[kind] = level;
	}
	return request;
}

function detailError(text: string): Error {
	return new Error(
		`history:// detail takes one level (${TRANSCRIPT_LEVELS.join(", ")}), kind:level pairs with kinds ${TRANSCRIPT_KINDS.join(", ")}, or both, like brief,user:full; got "${text}"`,
	);
}

function parseBudget(text: string): number {
	const budget = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!(budget >= MIN_BUDGET)) {
		throw new Error(`history:// budget must be a whole number of characters, at least ${MIN_BUDGET}; got "${text}"`);
	}
	return budget;
}

/** `3` (one turn), `3,5` (inclusive); negatives count back from the last turn. */
function parseTurns(text: string): number | [number, number] {
	const match = /^(-?\d+)(?:,(-?\d+))?$/.exec(text);
	if (!match) throw new Error(`history:// turns takes a turn or a range like 3,5 or -3,-1; got "${text}"`);
	return match[2] === undefined ? Number(match[1]) : [Number(match[1]), Number(match[2])];
}

/** Registry lookup for a `history://<id>` URL, bound to the caller's root. */
interface RefLookup {
	ref?: AgentRef;
	/** Registered, non-advisor refs. */
	visible: AgentRef[];
	root?: string;
	storage?: SessionStorage;
}

/**
 * Whether the roster scan of the caller's tree, whose root is `root`, leaves `ref` as it is. It replaces only a cold
 * parked subagent ref (no live session) that another tree registered, so such a ref stays only when its transcript
 * lies in the caller's tree; it never replaces a live ref, the main session or a ref of another status.
 */
function scanKeeps(ref: AgentRef, root: string | undefined): boolean {
	if (ref.kind !== "sub" || ref.status !== "parked" || ref.session !== null) return true;
	return typeof ref.sessionFile === "string" && root !== undefined && sessionFileBelongsToRoot(ref.sessionFile, root);
}

/**
 * How long a `history://` read waits for the session store in all, from the read's start. The store reads a transcript
 * only after the writes it queued for it have landed, and a busy store, or one that refuses writes and tries them
 * again, has kept those waiting for half a minute: without a bound, the caller's own timeout ends the read first and
 * nothing says why.
 */
export const HISTORY_STORE_WAIT_MS = 10_000;

/**
 * How long a `history://` read runs before it says what it waits for ({@link ResolveContext.onWaitNote}), and then
 * again each time that changes.
 */
export const HISTORY_WAIT_NOTE_MS = 3_000;

/** What {@link StoreWait}'s time answers once it has run out. */
const STORE_WAIT_OVER = Symbol("store wait over");

/**
 * The steering reasons (`toolCall.steeringSignal`) that end a history read once it has run {@link HISTORY_WAIT_NOTE_MS}:
 * a message from the user, from another agent, or from a peer over IRC. The others ("system": steering no person or
 * agent wrote, such as an advisor card or a hidden directive; "unknown": a queue that did not say who wrote it) let
 * it go on.
 */
const READ_ENDING_STEERING: Record<string, true> = { user: true, agent: true, irc: true };

/** What a read waits for now: the store or the session's writes, within the read's time, or its build, without. */
interface ReadPhase {
	readonly text: string;
	readonly limited: boolean;
	/** A cheaper read that the note names. */
	readonly hint?: string;
}

/**
 * The time one `history://` read may wait for the session store and for the session's writes in flight,
 * {@link HISTORY_STORE_WAIT_MS} from its start. A read can wait more than once (the agent list, then a transcript);
 * each wait gets only the time left. The caller's abort signal ends every wait and the build at once ({@link signal}).
 * After {@link HISTORY_WAIT_NOTE_MS} the read says what it waits for, and a message that comes in for the caller ends
 * it; a message that came earlier ends it at that moment. Dispose it when the read ends.
 */
class StoreWait implements Disposable {
	readonly #started = Date.now();
	readonly #over = Promise.withResolvers<typeof STORE_WAIT_OVER>();
	readonly #timer: NodeJS.Timeout;
	readonly #noteTimer: NodeJS.Timeout;
	readonly #stop = new AbortController();
	readonly #unlisten: () => void;
	readonly #onNote: ((note: string) => void) | undefined;
	#phase: ReadPhase | undefined;
	#noting = false;
	/** A message that ends the read came in before {@link HISTORY_WAIT_NOTE_MS}. */
	#messageIn = false;

	/** `reading` names the URL in the errors and notes. */
	constructor(reading: string, context: ResolveContext | undefined) {
		this.#onNote = context?.onWaitNote;
		const endForMessage = () =>
			this.#stop.abort(
				new Error(
					`${reading}: the read stopped after ${this.#seconds()} s because a message came in. Nothing was read; read again once it is answered.`,
				),
			);
		this.#timer = setTimeout(() => this.#over.resolve(STORE_WAIT_OVER), HISTORY_STORE_WAIT_MS);
		this.#noteTimer = setTimeout(() => {
			this.#noting = true;
			if (this.#messageIn) endForMessage();
			else this.#say();
		}, HISTORY_WAIT_NOTE_MS);
		const signal = context?.signal;
		const steering = context?.steeringSignal;
		const onStop = () => this.#stop.abort(signal?.reason);
		const onSteer = () => {
			const reason = steering?.reason;
			if (typeof reason !== "string" || !Object.hasOwn(READ_ENDING_STEERING, reason)) return;
			// The steering signal is the whole batch's, and an agent that gets many messages gets one often: a read
			// that ends within the note's time is not lost to it.
			if (this.#noting) endForMessage();
			else this.#messageIn = true;
		};
		if (signal?.aborted) onStop();
		else signal?.addEventListener("abort", onStop, { once: true });
		if (steering?.aborted) onSteer();
		else steering?.addEventListener("abort", onSteer, { once: true });
		this.#unlisten = () => {
			signal?.removeEventListener("abort", onStop);
			steering?.removeEventListener("abort", onSteer);
		};
	}

	/** Aborts when the caller stops the read or a message comes in for it; its reason is the error the read ends with. */
	get signal(): AbortSignal {
		return this.#stop.signal;
	}

	/**
	 * `work`, or an error that says what the read waited for once the read's time has run out, or the reason of
	 * {@link signal} once it aborts. `afterwards` says in that error when to read again, if not "a later try may work".
	 */
	async within<T>(work: Promise<T>, waitedFor: string, afterwards?: string): Promise<T> {
		const phase = { text: waitedFor, limited: true };
		this.#enter(phase);
		try {
			const result = await untilSignalled(Promise.race([work, this.#over.promise]), this.#stop.signal);
			if (result === STORE_WAIT_OVER) throw this.#overError(waitedFor, afterwards);
			return result;
		} finally {
			if (this.#phase === phase) this.#phase = undefined;
		}
	}

	/** A signal that aborts once the read's time has run out, with the error {@link within} gives for `waitedFor`. */
	limit(waitedFor: string): AbortSignal {
		const limit = new AbortController();
		void this.#over.promise.then(() => limit.abort(this.#overError(waitedFor)));
		return limit.signal;
	}

	/** From now on the read builds what `text` says, without a time limit; `hint` names a cheaper read. */
	building(text: string, hint?: string): void {
		this.#enter({ text, limited: false, hint });
	}

	#enter(phase: ReadPhase): void {
		const changed = this.#phase?.text !== phase.text;
		this.#phase = phase;
		if (this.#noting && changed) this.#say();
	}

	#say(): void {
		const phase = this.#phase;
		if (!this.#onNote || !phase || this.#stop.signal.aborted) return;
		const sofar = `${this.#seconds()} s so far`;
		this.#onNote(
			phase.limited
				? `${phase.text}; the read waits for it up to ${HISTORY_STORE_WAIT_MS / 1000} s (${sofar}).`
				: `${phase.text} (${sofar})${phase.hint ? `; ${phase.hint}` : ""}.`,
		);
	}

	#seconds(): number {
		return Math.round((Date.now() - this.#started) / 1000);
	}

	#overError(waitedFor: string, afterwards = "a later try may work"): Error {
		const seconds = HISTORY_STORE_WAIT_MS / 1000;
		return new Error(`${waitedFor}, ${seconds} s after the read started. Nothing was read; ${afterwards}.`);
	}

	[Symbol.dispose](): void {
		clearTimeout(this.#timer);
		clearTimeout(this.#noteTimer);
		this.#unlisten();
		this.#phase = undefined;
	}
}

/** What a read of `agentId`'s stored transcript waits for. */
function transcriptWait(agentId: string): string {
	return `history://${agentId}: the session store has not finished writing ${agentId}'s transcript`;
}

/**
 * A stored transcript without a single message. Rendered, it reads "no messages" as if the agent had done nothing,
 * while the agent may have failed before its first turn, or its entries may not be stored yet.
 */
function noStoredMessagesError(agentId: string): Error {
	return new Error(
		`history://${agentId}: the session store holds no messages of ${agentId}'s transcript, at most its header: ` +
			`${agentId} wrote none, as when it fails before its first turn, or the store has not stored them yet, as ` +
			`when it refused ${agentId}'s writes at its close, and then a later try may show them.`,
	);
}

/**
 * `full` for `history://current/full`, `archive` for `history://current/archive`,
 * `queued` for `history://current/queued/<index id>`, `bare` for `history://current`
 * (which means the same as `full` unless an agent is named `current`), undefined for
 * any other id; throws for any other `current/<path>`.
 */
function currentRoute(url: InternalUrl): "full" | "archive" | "queued" | "bare" | undefined {
	const agentId = url.rawHost || url.hostname;
	if (agentId.toLowerCase() !== "current") return undefined;
	if (!url.pathname || url.pathname === "/") return "bare";
	if (url.pathname === "/archive" && !url.search && !url.hash) return "archive";
	if (/^\/queued\/[^/]+$/.test(url.pathname) && !url.search && !url.hash) return "queued";
	if (url.pathname !== "/full" || url.hash) {
		throw new Error(
			"Invalid history://current route; use history://current/full, optionally with ?detail=, ?budget= or ?turns=, history://current/archive, or history://current/queued/<index id> (selectors may follow any)",
		);
	}
	return "full";
}

/** Humanize a last-activity timestamp as `Ns/Nm/Nh/Nd ago`. */
function formatAgo(timestamp: number): string {
	const diffMs = Math.max(0, Date.now() - timestamp);
	const secs = Math.floor(diffMs / 1000);
	if (secs < 60) return `${secs}s ago`;
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/** One row of the history index — either a registered ref or a disk-only transcript. */
interface IndexEntry {
	id: string;
	status: string;
	kind: string;
	parent: string;
	lastActivity: string;
}

/** `text` in a fence longer than any backtick run inside it. */
function codeFence(text: string, language: "json" | "text"): string {
	let longestBacktickRun = 0;
	for (const match of text.matchAll(/`+/g)) {
		longestBacktickRun = Math.max(longestBacktickRun, match[0].length);
	}
	const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
	return `${fence}${language}\n${text}\n${fence}`;
}

function jsonFence(text: string): string {
	return codeFence(text, "json");
}

function appendTextContent(lines: string[], content: string | readonly { type: string; text?: string }[]): void {
	if (typeof content === "string") {
		lines.push(content);
		return;
	}
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") lines.push(block.text);
		else if (block.type === "image") lines.push("[image]");
	}
}

/** A summary as the reader may see it: snapcompact `¶think:` sections go when it excludes reasoning. */
function summaryText(text: string, includeThinking: boolean): string {
	return includeThinking ? text : textWithoutThinking(text);
}

function appendRawMessage(lines: string[], message: AgentMessage, includeThinking: boolean): void {
	switch (message.role) {
		case "user":
		case "developer":
			lines.push(`### ${message.role}`);
			appendTextContent(lines, message.content);
			return;
		case "assistant": {
			const assistantMessage = message as AssistantMessage;
			lines.push("### assistant");
			for (const block of assistantMessage.content) {
				if (block.type === "text") lines.push(block.text);
				else if (block.type === "thinking") {
					if (includeThinking) lines.push("<thinking>", block.thinking, "</thinking>");
				} else if (block.type === "toolCall") {
					lines.push(`#### tool call: ${block.name} (${block.id})`);
					lines.push(jsonFence(JSON.stringify(block.arguments, null, 2) ?? "null"));
				} else if (block.type === "redactedThinking") {
					// Opaque provider-encrypted reasoning: keep a marker for the
					// block's presence, not the undecipherable blob.
					lines.push(`[redacted thinking: ${block.data.length} chars omitted]`);
				} else if (block.type === "anthropicServerTool") {
					// Serialize the complete retained server block. Reconstructing a
					// projected subset silently drops metadata (e.g. `caller`) that
					// recovery may need, and server-side search results can hold the
					// only copy of research from before the rollover.
					lines.push(`#### server tool: ${block.block.type}`);
					lines.push(jsonFence(JSON.stringify(block.block, null, 2) ?? "null"));
				} else if (block.type === "image") {
					// Metadata only: base64 bytes are not recoverable text and would
					// dominate the rendered history.
					lines.push(`[image: ${block.mimeType}, ${block.data.length} base64 chars omitted]`);
				} else if (block.type === "fallback") {
					lines.push(`[provider fallback: ${block.from.model} to ${block.to.model}]`);
				}
			}
			return;
		}
		case "toolResult":
			lines.push(`### tool result: ${message.toolName} (${message.toolCallId})${message.isError ? " [error]" : ""}`);
			appendTextContent(lines, message.content);
			return;
		case "bashExecution": {
			const bashMessage = message as BashExecutionMessage;
			lines.push(
				"### bash execution",
				bashExecutionToText(bashMessage),
				jsonFence(
					JSON.stringify(
						{
							exitCode: bashMessage.exitCode,
							cancelled: bashMessage.cancelled,
							truncated: bashMessage.truncated,
							meta: bashMessage.meta,
							imageCount: bashMessage.images?.length ?? 0,
						},
						null,
						2,
					) ?? "null",
				),
			);
			return;
		}
		case "pythonExecution": {
			const pythonMessage = message as PythonExecutionMessage;
			lines.push(
				"### python execution",
				pythonExecutionToText(pythonMessage),
				jsonFence(
					JSON.stringify(
						{
							exitCode: pythonMessage.exitCode,
							cancelled: pythonMessage.cancelled,
							truncated: pythonMessage.truncated,
							meta: pythonMessage.meta,
						},
						null,
						2,
					) ?? "null",
				),
			);
			return;
		}
		case "custom":
		case "hookMessage": {
			const customMessage = message as CustomMessage | HookMessage;
			lines.push(`### ${customMessage.role} (${customMessage.customType})`);
			if (includeThinking || customMessage.customType !== INTERRUPTED_THINKING_MESSAGE_TYPE)
				appendTextContent(lines, customMessage.content);
			return;
		}
		case "branchSummary": {
			const branchSummary = message as BranchSummaryMessage;
			lines.push(
				`### branch summary (from ${branchSummary.fromId})`,
				summaryText(branchSummary.summary, includeThinking),
			);
			return;
		}
		case "compactionSummary": {
			const compactionSummary = message as CompactionSummaryMessage;
			lines.push(
				`### compaction summary (${compactionSummary.tokensBefore} tokens before)`,
				summaryText(compactionSummary.summary, includeThinking),
			);
			return;
		}
		case "fileMention": {
			const fileMention = message as FileMentionMessage;
			lines.push("### file mention");
			for (const file of fileMention.files) {
				lines.push(`<file path="${file.path}">`);
				if (file.content) lines.push(file.content);
				if (file.image) lines.push("[image]");
				lines.push("</file>");
			}
			return;
		}
		default:
			lines.push(jsonFence(JSON.stringify(message, null, 2) ?? "null"));
			return;
	}
}

function renderRawEntry(lines: string[], entry: SessionEntry, includeThinking: boolean): void {
	lines.push(
		`## Entry ${entry.id} · ${entry.type}`,
		"",
		`Parent: ${entry.parentId ?? "root"}`,
		`Timestamp: ${entry.timestamp}`,
		"",
	);
	if (entry.type === "message") {
		appendRawMessage(lines, entry.message, includeThinking);
		return;
	}
	if (entry.type === "compaction") {
		lines.push(
			"> Context window boundary: compaction",
			"",
			`First kept entry: ${entry.firstKeptEntryId}`,
			`Tokens before: ${entry.tokensBefore}`,
			"",
			summaryText(entry.summary, includeThinking),
		);
		return;
	}
	if (entry.type === "reset_boundary") {
		lines.push("> Context window boundary: reset");
		return;
	}
	if (entry.type === "branch_summary") {
		lines.push(`From entry: ${entry.fromId}`, "", summaryText(entry.summary, includeThinking));
		return;
	}
	if (!includeThinking && entry.type === "custom_message" && entry.customType === INTERRUPTED_THINKING_MESSAGE_TYPE) {
		lines.push("[archived reasoning omitted]");
		return;
	}
	if (!includeThinking && entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE) {
		// This diagnostic record stores even the private partial response that never became a message.
		const data = isRecord(entry.data) ? entry.data : {};
		lines.push(
			jsonFence(
				JSON.stringify(
					{
						customType: entry.customType,
						provider: data.provider,
						model: data.model,
						stopType: data.stopType,
						category: data.category,
						requestId: data.requestId,
						usage: data.usage,
					},
					null,
					2,
				),
			),
		);
		return;
	}
	lines.push(jsonFence(JSON.stringify(entry, null, 2) ?? "null"));
}

/**
 * The branch's entries as transcript messages, every one kept: the branch is
 * already the selected path, so no leaf is resolved again, and a call whose
 * result has not landed stays. Summaries keep archived reasoning only when
 * `includeThinking`.
 */
function branchTranscriptMessages(entries: readonly SessionEntry[], includeThinking: boolean): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (const entry of entries) {
		if (entry.type === "message") {
			messages.push(entry.message);
		} else if (entry.type === "custom_message") {
			const message = customMessageEntryMessage(entry);
			if (message) messages.push(message);
		} else if (entry.type === "compaction") {
			messages.push(
				createCompactionSummaryMessage(
					summaryText(entry.summary, includeThinking),
					entry.tokensBefore,
					entry.timestamp,
				),
			);
		} else if (entry.type === "branch_summary" && entry.summary) {
			messages.push(
				createBranchSummaryMessage(summaryText(entry.summary, includeThinking), entry.fromId, entry.timestamp),
			);
		}
	}
	return messages;
}

interface LiveTranscript {
	content: string;
	note: string;
}

/**
 * Render a live session's whole transcript, compacted turns and running tool
 * calls included, on its home thread. When the handle cannot build a live
 * transcript (a closed unwatched mirror, or a minimal handle without a home
 * RPC), fall back to the persisted session file with file provenance, and
 * back to `session.messages` when the file is not on disk yet. The read first
 * waits, within its time (`wait`), for the messages the session has ended but
 * not yet recorded; the build has no time limit, and `wait.signal` stops it at
 * its next pause. The file is read within the read's time; when that runs out,
 * the read fails rather than show `session.messages`, which for such a handle
 * is not the agent's current text: a closed mirror's last copy, or a call over
 * a closed bridge. A session that closes on this thread is read from its stored
 * transcript too, as a closed agent is, when its live read fails.
 */
async function renderLiveTranscript(
	session: AgentSessionHandle,
	agentId: string,
	wait: StoreWait,
	sessionFile: string | null | undefined,
	status: AgentRef["status"],
	storage: SessionStorage | undefined,
	options: TranscriptViewOptions,
): Promise<LiveTranscript> {
	let closing = false;
	if (typeof Reflect.get(session, "renderTranscript") === "function") {
		const writesWait = `history://${agentId}: ${agentId}'s session has not finished recording its latest messages`;
		// A session on this thread settles here, so the note tells this wait from the build; a remote handle's
		// `renderTranscript` settles on its own thread, within `wait.limit(writesWait)` too.
		const settle: unknown = Reflect.get(session, "settleInFlightMessagePersistence");
		if (typeof settle === "function") {
			// A failed write leaves nothing to wait for.
			const settled = Promise.resolve(settle.call(session) as Promise<void>).catch(() => {});
			await wait.within(settled, writesWait);
		}
		const whole = options.turns === undefined;
		wait.building(
			`history://${agentId}: building ${agentId}'s ${whole ? "whole " : ""}transcript`,
			whole ? "`?turns=-2` reads the newest turns without building the rest" : undefined,
		);
		try {
			// A stop or a message ends the read at once, also on a handle that does not watch the signal itself.
			const content = await untilSignalled(
				session.renderTranscript(options, wait.signal, wait.limit(writesWait)),
				wait.signal,
			);
			if (content !== null) return { content, note: "Source: live session" };
		} catch (error) {
			// A close stores the session's own writes, closes its store of older entries, and lets the entries go
			// only after the session store finished the writes of the session's subagents and of the sessions it left,
			// which a busy store holds for tens of seconds. A live read in between fails, while the stored transcript
			// already holds the whole session.
			if (wait.signal.aborted || !sessionFile || Reflect.get(session, "isDisposed") !== true) throw error;
			closing = true;
		}
	} else if (isAgentViewSession(session)) {
		const transcript = session.buildTranscriptSessionContext({ keepInFlightToolCalls: true }).messages;
		if (transcript.length > 0) {
			const content = await renderInSlices(
				transcript,
				options,
				wait,
				`history://${agentId}: rendering ${agentId}'s transcript`,
			);
			return { content, note: "Source: live session" };
		}
	}
	if (sessionFile) {
		// The live read may have used the time too, so the error does not blame the store.
		const waitedFor = closing
			? `history://${agentId}: ${agentId}'s session is closing, and the read of its transcript had not finished`
			: `history://${agentId}: the read of ${agentId}'s transcript had not finished`;
		const persisted = await wait.within(loadSessionTranscriptReadOnly(sessionFile, storage), waitedFor);
		if (persisted.length > 0) {
			return {
				content: await renderInSlices(persisted, options, wait, storedRendering(agentId)),
				note: `Source: session file (read-only, ${closing ? "closing" : status})`,
			};
		}
		if (closing) throw noStoredMessagesError(agentId);
	}
	const content = await renderInSlices(
		session.messages,
		options,
		wait,
		`history://${agentId}: rendering ${agentId}'s messages`,
	);
	return { content, note: "Source: live session" };
}

/** What the build of `agentId`'s stored transcript says it does. */
function storedRendering(agentId: string): string {
	return `history://${agentId}: rendering ${agentId}'s stored transcript`;
}

/**
 * `messages` rendered per `options` in slices of the event loop, so the screen and input keep up and `wait.signal`
 * ends the build at its next pause; `doing` says what it builds, for the read's note.
 */
async function renderInSlices(
	messages: readonly AgentMessage[],
	options: TranscriptViewOptions,
	wait: StoreWait,
	doing: string,
): Promise<string> {
	wait.signal.throwIfAborted();
	wait.building(doing);
	const rendered = await runSlicedWorkWhile(
		renderTranscriptMessagesWork(messages, options),
		() => !wait.signal.aborted,
	);
	if (!rendered) throw wait.signal.reason;
	return rendered.value.text;
}

/**
 * Render every persisted entry on the caller's live branch without the
 * compaction filters that shape model context. Each block begins with the
 * durable session-entry id, making references unambiguous across compactions
 * and branch rewinds. `includeThinking: false` leaves assistant reasoning out,
 * for a reader whose classifier refuses its own reasoning quoted back as text
 * (`classifier-cot-extraction`, Claude's `reasoning_extraction`).
 */
export function formatCurrentBranchFullHistory(
	entries: readonly SessionEntry[],
	options: { includeThinking: boolean } = { includeThinking: true },
): string {
	const lines = [
		"# Current branch — full history",
		"",
		"Source: caller-bound live session branch. Context-window boundaries are retained below; this view never uses a registry or on-disk fallback.",
		"",
	];
	for (const entry of entries) {
		renderRawEntry(lines, entry, options.includeThinking);
		lines.push("");
	}
	return `${lines.join("\n").trim()}\n`;
}

/**
 * A call's arguments one per line: a one-line value reads `key: value`, a
 * multi-line one keeps its own lines in a fence, so line search finds them.
 */
function appendArchivedArguments(lines: string[], args: ToolCall["arguments"]): void {
	const start = lines.length;
	for (const key in args) {
		const label = escapeHarnessTags(key);
		const value = args[key];
		const text = escapeHarnessTags(
			typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value)),
		);
		if (text.includes("\n")) lines.push(`${label}:`, codeFence(text, typeof value === "string" ? "text" : "json"));
		else lines.push(`${label}: ${text}`);
	}
	if (lines.length === start) lines.push("(no arguments)");
}

function appendArchivedResult(lines: string[], result: ToolResultMessage, entryId: string): void {
	lines.push(
		`## result ${escapeHarnessTags(result.toolCallId)} · ${escapeHarnessTags(result.toolName)} · entry ${entryId}${result.isError ? " · error" : ""}`,
		"",
	);
	// A pruned or collapsed result holds only the harness's replacement note.
	if (result.prunedAt !== undefined || result.collapsedStub) {
		lines.push("[result pruned]");
		return;
	}
	const texts: string[] = [];
	let nonText = 0;
	for (const block of result.content) {
		if (block.type === "text") texts.push(block.text);
		else nonText++;
	}
	if (texts.length > 0) lines.push(codeFence(escapeHarnessTags(texts.join("\n")), "text"));
	if (nonText > 0) lines.push(`[${nonText} non-text block${nonText === 1 ? "" : "s"} omitted]`);
	if (texts.length === 0 && nonText === 0) lines.push("(empty)");
}

/**
 * Text tool calls and results on `[start, end)` of the branch, oldest first:
 * assistant `toolCall` blocks (name, id, arguments) and tool result text. User
 * and assistant prose, reasoning, notices, summaries and non-text blocks stay
 * out, as do turns model context drops (retried attempts) and exchanges whose
 * result was collapsed out of it. Harness tags in recovered text are escaped so
 * it cannot pose as one.
 */
function formatSnapcompactArchive(span: SnapcompactArchiveSpan): string {
	const lines = [
		"# Current branch — SnapCompact archive",
		"",
		`Tool calls and results before the retained tail of compaction ${span.compaction.id}. Historical evidence only.`,
		"",
	];
	let count = 0;
	for (const item of snapcompactArchiveItems(span)) {
		if ("call" in item) {
			const { call, entryId } = item;
			lines.push(`## call ${escapeHarnessTags(call.id)} · ${escapeHarnessTags(call.name)} · entry ${entryId}`, "");
			appendArchivedArguments(lines, call.arguments);
		} else {
			appendArchivedResult(lines, item.result, item.entryId);
		}
		lines.push("");
		count++;
	}
	if (count === 0) lines.push("(no tool calls archived)");
	return `${lines.join("\n").trim()}\n`;
}

/**
 * Handler for history:// URLs.
 *
 * Resolves agent ids against the registry, then falls back to retained `.jsonl`
 * transcripts, serving read-only history for live, parked, and unregistered agents.
 */
export class HistoryProtocolHandler implements ProtocolHandler {
	readonly scheme = "history";
	readonly spec: SchemeSpec = { backing: "virtual", selectors: "lines", immutable: false, linkable: true };

	promptDoc(): string {
		return historyPromptDoc.trim();
	}

	/**
	 * The JSONL session file the transcript is rendered from. The index,
	 * `history://current/full`, `history://current/archive` and
	 * `history://current/queued/<id>` render from memory, so they locate to null,
	 * as do live agents without a session file and unknown ids.
	 */
	async locate(url: InternalUrl, context?: ResolveContext): Promise<string | null> {
		const current = currentRoute(url);
		if (current === "full" || current === "archive" || current === "queued") return null;
		const agentId = url.rawHost || url.hostname;
		if (!agentId) return null;
		using wait = new StoreWait(`history://${agentId}`, context);
		const { ref, root, storage } = await this.#lookup(agentId, context, wait);
		if (!ref && current === "bare") return null;
		// A custom storage key is not a physical path a caller can open.
		if (storage) return null;
		if (ref?.sessionFile) return ref.sessionFile;
		if (ref?.session) return null;
		return (await this.#findTranscript(ref?.id ?? agentId, root, undefined))?.file ?? null;
	}

	/**
	 * The registry roster as the caller sees it: the caller root's persisted
	 * roster is refreshed first, and its own backend bounds transcript reads.
	 * Both the bare index and `history://<id>` lookups read this one source.
	 * `reading` names the URL in the error of a store that does not answer in the read's time (`wait`).
	 */
	async #roster(
		context: ResolveContext | undefined,
		reading: string,
		wait: StoreWait,
	): Promise<Omit<RefLookup, "ref">> {
		const storage = callerTranscriptStorage(context);
		const registry = (storage && context?.agentRegistry) || AgentRegistry.global();
		// Mostly the first scan reads the head of each of the tree's transcripts (each read also waits for any write
		// the store queued for it); it goes on after a read stops waiting, and a read after it ends answers at once.
		const scanWait = `${reading}: the read lists this session's saved agents first, and they are still being read from the session store`;
		const scanRetry = "the reading goes on without this read, so try again in a moment";
		// A caller resolving a possibly-parked id refreshes its own root's
		// persisted roster first: a same-named parked ref restored by another
		// root's scan must not be served (or listed as known) in its place.
		// The refresh is latched per root, so a settled roster never re-scans.
		const root = context?.sessionFile
			? await wait.within(requirePersistedRoster(registry, context.sessionFile, storage), scanWait, scanRetry)
			: undefined;
		// A caller without its own transcript scans the main session's tree when its storage matches, as message
		// discovery does, so the tree's parked agents are listed; its listing stays unscoped.
		if (context && !context.sessionFile) {
			await wait.within(ensurePersistedRoster(registry, undefined, storage), scanWait, scanRetry);
		}
		// Advisor transcripts are observability-only and never show up in agent-facing history.
		const visible = registry
			.list()
			.filter(ref => ref.kind !== "advisor" && isTranscriptRefInScope(ref, root, storage));
		return { visible, root, storage };
	}

	/**
	 * Find the registry ref for `agentId` (exact, then case-insensitive),
	 * skipping advisor transcripts.
	 */
	async #lookup(agentId: string, context: ResolveContext | undefined, wait: StoreWait): Promise<RefLookup> {
		const exact = await this.#exactLookup(agentId, context, wait);
		if (exact) return exact;
		const { visible, root, storage } = await this.#roster(context, `history://${agentId}`, wait);
		let ref = visible.find(candidate => candidate.id === agentId);
		if (!ref) {
			// Case-insensitive fallback: agent ids are human-typed (e.g. AuthLoader).
			const lower = agentId.toLowerCase();
			ref = visible.find(candidate => candidate.id.toLowerCase() === lower);
		}
		return { ref, visible, root, storage };
	}

	/**
	 * The agent of the caller's tree that `agentId` names, found without the roster scan when the scan would not change
	 * the answer, as a message to that name finds it: the ref registered as exactly `agentId` ({@link scanKeeps}); the
	 * root session's direct child of that name ({@link #registerRootChild}); or the one agent whose id matches it
	 * ignoring case ({@link #caseMatch}). The scan reads every transcript of the tree from the store and waits for each
	 * write queued for them. Only an unknown name's error lists the refs, so `visible` is the registry's now.
	 */
	async #exactLookup(
		agentId: string,
		context: ResolveContext | undefined,
		wait: StoreWait,
	): Promise<RefLookup | undefined> {
		const storage = callerTranscriptStorage(context);
		const registry = (storage && context?.agentRegistry) || AgentRegistry.global();
		const ref =
			registry.get(agentId) ??
			(await this.#registerRootChild(agentId, context, registry, storage, wait)) ??
			(await this.#caseMatch(agentId, context, registry, storage, wait));
		if (!ref) return undefined;
		const sessionFile = context?.sessionFile;
		// The root the scan would resolve, climbing the stored parents; it reads no transcript.
		const root = sessionFile
			? await wait.within(
					resolveRosterRoot(registry, sessionFile, storage),
					`history://${agentId}: the session store has not answered where this session's tree starts`,
				)
			: undefined;
		const inScope = (candidate: AgentRef) =>
			candidate.kind !== "advisor" && isTranscriptRefInScope(candidate, root, storage);
		if (!inScope(ref) || !scanKeeps(ref, root)) return undefined;
		return { ref, visible: registry.list().filter(inScope), root, storage };
	}

	/**
	 * The root session's direct child `<root>/<agentId>.jsonl`, registered from that one transcript as the scan would
	 * register it (`registerRootChildTranscript`). The scan leaves out the Vibe children the root's spawn records name:
	 * the root session gives them from its own records, and a helper takes them from the root's live session on this
	 * thread, as the scan does. Undefined for any other caller, or when only the scan can tell.
	 */
	async #registerRootChild(
		agentId: string,
		context: ResolveContext | undefined,
		registry: AgentRegistryApi,
		storage: SessionStorage | undefined,
		wait: StoreWait,
	): Promise<AgentRef | undefined> {
		const sessionFile = context?.sessionFile;
		const session = context?.session;
		if (!sessionFile || !session) return undefined;
		const helper = isSubagentToolSession(session);
		const manager = helper ? undefined : session.sessionManager;
		if (!helper && !manager) return undefined;
		const registered = await wait.within(
			registerRootChildTranscript(registry, sessionFile, agentId, storage, root =>
				root === sessionFile && manager
					? persistedVibeChildIds(manager.getEntriesView?.() ?? manager.getEntries())
					: undefined,
			),
			transcriptWait(agentId),
		);
		return registered === agentId ? registry.get(agentId) : undefined;
	}

	/**
	 * The one registered agent whose id matches `agentId` ignoring case (`history://main` for the main session), when
	 * the tree holds no transcript of exactly `agentId` (`hasTreeTranscript`): the scan could register that one, and its
	 * exact id would win. Undefined for no match, two matches, or when only the scan can tell.
	 */
	async #caseMatch(
		agentId: string,
		context: ResolveContext | undefined,
		registry: AgentRegistryApi,
		storage: SessionStorage | undefined,
		wait: StoreWait,
	): Promise<AgentRef | undefined> {
		const lower = agentId.toLowerCase();
		const [match, ...others] = registry
			.list()
			.filter(ref => ref.kind !== "advisor" && ref.id.toLowerCase() === lower);
		if (!match || others.length > 0) return undefined;
		const exact = await wait.within(
			hasTreeTranscript(registry, context?.sessionFile, agentId, storage),
			transcriptWait(agentId),
		);
		return exact === false ? match : undefined;
	}

	#resolveCurrentFull(url: InternalUrl, context: ResolveContext | undefined): InternalResource {
		if (!context?.experimentalContextManagement) {
			throw new Error(
				"history://current/full is available only when compaction.experimentalContextManagement is enabled; " +
					"list agent transcripts with history://",
			);
		}
		const branch = context.getSessionBranch?.();
		if (!branch) {
			throw new Error("history://current/full requires a bound live session branch");
		}
		// The caller reads its own branch: reasoning goes back to the model that wrote it.
		const reader = context.session?.getActiveModel?.();
		let content: string;
		let note: string;
		if (HISTORY_QUERY_OPTIONS.some(option => url.searchParams.has(option))) {
			// A view option reads the branch as `history://<id>` does, compacted turns included.
			const options = historyViewOptions(url, "# Current branch", reader);
			const summaryThinking = (options.detail.thinking ?? "omit") !== "omit";
			let view = renderTranscriptMessages(branchTranscriptMessages(branch, summaryThinking), options);
			// A budget can settle `thinking:auto` on omit; archived reasoning in summaries goes with it.
			if (summaryThinking && view.detail.thinking === "omit") {
				view = renderTranscriptMessages(branchTranscriptMessages(branch, false), options);
			}
			content = view.text;
			note = "Source: caller-bound live session branch (transcript view)";
		} else {
			content = formatCurrentBranchFullHistory(branch, {
				includeThinking: reader !== undefined && readerIncludesThinking(reader),
			});
			note = "Source: caller-bound live session branch (full, uncompacted)";
		}
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: [note],
		};
	}

	#resolveCurrentArchive(url: InternalUrl, context: ResolveContext | undefined): InternalResource {
		const span = context?.session && snapcompactArchiveSpan(context.session);
		if (!span) throw new Error("history://current/archive: no SnapCompact archive on the caller's own live session");
		// A search must not bring the entire archived journal back into resident memory.
		const content = readColdTransiently(() => formatSnapcompactArchive(span));
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: ["Source: caller-bound live session branch (SnapCompact archive, tool calls and results)"],
		};
	}

	#resolveCurrentQueued(url: InternalUrl, context: ResolveContext | undefined): InternalResource {
		const indexId = decodeURIComponent(url.pathname.slice("/queued/".length));
		const manager = context?.session ? ownedSessionJournal(context.session) : "no session";
		if (typeof manager === "string") {
			throw new Error("history://current/queued: no live session of the caller's own to read it from");
		}
		const getEntry = manager.getEntry?.bind(manager);
		const index = getEntry?.(indexId);
		// An index lists what one digest stands for; a stored message's own entry (named when a write failed) reads alone.
		const entryIds =
			index?.type === "custom" && index.customType === QUEUED_INDEX_CUSTOM_TYPE && isRecord(index.data)
				? index.data.entryIds
				: index?.type === "custom_message" && index.excludeFromContext
					? [indexId]
					: undefined;
		if (!Array.isArray(entryIds)) {
			throw new Error(`history://current/queued/${indexId}: this session stores no queued messages under that id`);
		}
		// Each record is read once, for this document; none stays in resident memory.
		const content = readColdTransiently(() => {
			const entries: { id: string; message: AgentMessage }[] = [];
			for (const id of entryIds) {
				const entry = typeof id === "string" ? getEntry?.(id) : undefined;
				const message = entry?.type === "custom_message" ? customMessageEntryMessage(entry) : undefined;
				if (message) entries.push({ id: entry!.id, message });
			}
			return renderQueuedDocument(entries);
		});
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: [`Source: caller-bound live session, ${entryIds.length} queued messages stored out of the context`],
		};
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const current = currentRoute(url);
		if (current === "full") return this.#resolveCurrentFull(url, context);
		if (current === "archive") return this.#resolveCurrentArchive(url, context);
		if (current === "queued") return this.#resolveCurrentQueued(url, context);
		const agentId = url.rawHost || url.hostname;
		// One time for every wait of this read on the store, from here.
		using wait = new StoreWait(agentId ? `history://${agentId}` : "history://", context);
		if (!agentId) {
			const { visible, root, storage } = await this.#roster(context, "history://", wait);
			const content = await this.#renderIndex(visible, root, storage);
			return {
				url: url.href,
				content,
				contentType: "text/markdown",
				size: Buffer.byteLength(content, "utf-8"),
			};
		}

		const { ref, visible, root, storage } = await this.#lookup(agentId, context, wait);
		const reader = context?.session ? (context.session.getActiveModel?.() ?? null) : undefined;
		// No agent is named `current`: the caller means its own session's history.
		if (!ref && current === "bare") return this.#resolveCurrentFull(url, context);
		if (!ref) {
			// A registry miss can still have a retained transcript in the caller's tree.
			const retained = await this.#resolveRetained(url, agentId, root, storage, reader, wait);
			if (retained) return { ...retained, url: url.href };

			const known = visible.map(candidate => candidate.id);
			const knownStr = known.length > 0 ? known.join(", ") : "none";
			throw new Error(`Unknown agent: ${agentId}\nKnown agents: ${knownStr}\nList all with history://`);
		}

		if (!ref.session && !ref.sessionFile) {
			// No live session and no retained sessionFile: the transcript may still
			// be present in the caller's artifacts tree.
			const retained = await this.#resolveRetained(url, ref.id, root, storage, reader, wait);
			if (retained) return { ...retained, url: url.href };
			if (ref.status === "running") {
				// Registered before its session or JSONL exists: the worker is alive,
				// its transcript just has not been written yet.
				const content = [
					`# ${ref.id} (${ref.status})`,
					"",
					"No transcript has been written yet.",
					`Started ${formatAgo(ref.createdAt)}.`,
					"",
				].join("\n");
				return {
					url: url.href,
					content,
					contentType: "text/markdown",
					size: Buffer.byteLength(content, "utf-8"),
					notes: ["Source: agent registry (no transcript yet)"],
				};
			}
			throw new Error(`Agent ${ref.id} has no transcript: session is gone and no session file was retained`);
		}

		const options = historyViewOptions(url, `# ${ref.id} (${ref.status})`, reader);
		const notes: string[] = [];
		let content: string;
		if (ref.session) {
			const live = await renderLiveTranscript(
				ref.session,
				ref.id,
				wait,
				ref.sessionFile,
				ref.status,
				storage,
				options,
			);
			content = live.content;
			notes.push(live.note);
		} else {
			const messages = await wait.within(
				loadSessionTranscriptReadOnly(ref.sessionFile!, storage),
				transcriptWait(ref.id),
			);
			// A running agent whose transcript is written elsewhere may have none stored yet.
			if (messages.length === 0 && ref.status !== "running") throw noStoredMessagesError(ref.id);
			content = await renderInSlices(messages, options, wait, storedRendering(ref.id));
			notes.push(`Source: session file (read-only, ${ref.status})`);
		}

		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: storage ? undefined : (ref.sessionFile ?? undefined),
			notes,
		};
	}

	/**
	 * Load a retained transcript. A caller root has priority for disk-backed lookups
	 * and is the only tree searched for custom backends.
	 */
	async #resolveRetained(
		url: InternalUrl,
		agentId: string,
		root: string | undefined,
		storage: SessionStorage | undefined,
		reader: Model | null | undefined,
		wait: StoreWait,
	): Promise<InternalResource | undefined> {
		const match = await wait.within(this.#findTranscript(agentId, root, storage), transcriptWait(agentId));
		if (!match) return undefined;
		const messages = await wait.within(loadSessionTranscriptReadOnly(match.file, storage), transcriptWait(match.id));
		if (messages.length === 0) throw noStoredMessagesError(match.id);
		const content = await renderInSlices(
			messages,
			historyViewOptions(url, `# ${match.id} (${storage ? "stored" : "on disk"})`, reader),
			wait,
			storedRendering(match.id),
		);
		return {
			url: "",
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: storage ? undefined : match.file,
			notes: ["Source: session file (read-only, unregistered)"],
		};
	}

	/** Retained `<id>.jsonl` for `agentId`: exact id wins, else the last case-insensitive match. */
	async #findTranscript(
		agentId: string,
		root: string | undefined,
		storage: SessionStorage | undefined,
	): Promise<{ id: string; file: string } | undefined> {
		const files = await transcriptFiles(root, storage);
		const lower = agentId.toLowerCase();
		let match: { id: string; file: string } | undefined;
		for (const [id, file] of files) {
			if (id === agentId || id.toLowerCase() === lower) {
				match = { id, file };
				if (id === agentId) break;
			}
		}
		return match;
	}

	async #renderIndex(
		refs: AgentRef[],
		root: string | undefined,
		storage: SessionStorage | undefined,
	): Promise<string> {
		const entries: IndexEntry[] = refs.map(ref => ({
			id: ref.id,
			status: ref.status,
			kind: ref.kind,
			parent: ref.parentId ?? "—",
			lastActivity: formatAgo(ref.lastActivity),
		}));
		// Merge retained transcripts for agents absent from the registry.
		const registered = new Set(refs.map(ref => ref.id));
		for (const id of (await transcriptFiles(root, storage)).keys()) {
			if (registered.has(id)) continue;
			entries.push({ id, status: storage ? "stored" : "on disk", kind: "—", parent: "—", lastActivity: "—" });
		}

		const lines: string[] = ["# Agents", ""];
		if (entries.length === 0) {
			lines.push("No agents registered.");
			return `${lines.join("\n")}\n`;
		}
		lines.push("| id | status | kind | parent | last activity |", "|---|---|---|---|---|");
		for (const entry of entries) {
			lines.push(`| ${entry.id} | ${entry.status} | ${entry.kind} | ${entry.parent} | ${entry.lastActivity} |`);
		}
		lines.push("", "Read a transcript with `read history://<id>`.");
		return `${lines.join("\n")}\n`;
	}

	async complete(_query?: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const completions: UrlCompletion[] = [];
		const seen = new Set<string>();
		using wait = new StoreWait("history://", context);
		const { visible, root, storage } = await this.#roster(context, "history://", wait);
		for (const ref of visible) {
			seen.add(ref.id);
			completions.push({
				value: ref.id,
				description: `${ref.status} · ${ref.kind}${ref.parentId ? ` · parent ${ref.parentId}` : ""}`,
			});
		}
		const ids = storage ? (await transcriptFiles(root, storage)).keys() : await diskIdsForCompletion();
		for (const id of ids) {
			if (seen.has(id)) continue;
			seen.add(id);
			completions.push({ value: id, description: storage ? "stored" : "on disk" });
		}
		return completions;
	}
}
