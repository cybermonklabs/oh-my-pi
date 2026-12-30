/**
 * RPC Client for programmatic access to the coding agent.
 *
 * Spawns the agent in RPC mode and provides a typed API for all operations.
 */

import { isPromise } from "node:util/types";
import type { AgentEvent, AgentMessage, AgentToolResult, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { isRecord, ptree, readJsonl, toError } from "@oh-my-pi/pi-utils";
import {
	type EntryPatch,
	entryAcceptsPatch,
	isEntryPatchRecord,
	isReplayedRecord,
	replayedPatchesOf,
	setPatchedFields,
} from "@oh-my-pi/pi-utils/entry-patches";
import type { LogoutAccount } from "@oh-my-pi/pi-tui/overlays/logout-account-selector";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import type { FileSink } from "bun";
import type { BashResult } from "../../exec/bash-executor";
import type { AgentSessionEvent, SessionStats } from "../../session/agent-session";
import type { CacheWarmingMode } from "../../session/cache-warmer";
import type { FileEntry, SessionEntry, SessionTreeNode } from "../../session/session-entries";
import type { WithheldEntryInfo } from "../../session/session-manager";
import type { SessionLeaseReport } from "../../session/session-storage";
import { applyRecordsForReader, transcriptMessageForReader } from "../../session/withheld";
import { MAX_RPC_FRAME_BYTES, MAX_RPC_REASSEMBLED_BYTES, RpcFrameDecoder, type RpcProtocolVersion } from "./rpc-frame";
import type { RpcGoalOp, RpcGoalResult } from "./rpc-goal";
import {
	RPC_MESSAGES_PAGE_BUSY_ERROR,
	RPC_MESSAGES_PAGE_STALE_ERROR,
	type RpcMessagesPage,
	type RpcMessagesPageOptions,
} from "./rpc-messages";
import type {
	RpcAbortAndRestoreQueueResult,
	RpcBranchResult,
	RpcAvailableCommandsUpdateFrame,
	RpcBtwDeltaFrame,
	RpcBtwHistoryRecord,
	RpcBtwRecordFrame,
	RpcAvailableSlashCommand,
	RpcCommand,
	RpcDictationFrame,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcHandoffResult,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolDefinition,
	RpcHostToolResult,
	RpcHostToolUpdate,
	RpcLiveFrame,
	RpcNavigateTreeResult,
	RpcOpenSessionResult,
	RpcPreviewWithheldOutcome,
	RpcPromptResultFrame,
	RpcRemoveQueuedMessageResult,
	RpcResolveWithheldChoice,
	RpcResolveWithheldOutcome,
	RpcResponse,
	RpcSessionChangeData,
	RpcSessionSettledFrame,
	RpcSessionState,
	RpcSubagentEventFrame,
	RpcSubagentLifecycleFrame,
	RpcSubagentMessagesResult,
	RpcSubagentProgressFrame,
	RpcSubagentSnapshot,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";

/** Distributive Omit that works with union types */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** RpcCommand without the id field (for internal send) */
type RpcCommandBody = DistributiveOmit<RpcCommand, "id">;

/** Process transport consumed by {@link RpcClient}. */
export interface RpcAgentProcess {
	stdin: {
		write(data: string | Uint8Array): unknown;
	};
	stdout: ReadableStream<Uint8Array>;
	peekStderr(): string;
	kill(signal?: Parameters<ptree.ChildProcess["kill"]>[0], graceMs?: number): void;
	exited: Promise<number>;
}

export interface RpcClientOptions {
	/** Path to the CLI entry point (default: `dist/cli.js`). */
	cliPath?: string;
	/**
	 * Agent launcher override. An argv prefix receives the normal RPC/model args
	 * appended; a builder receives those args and returns the complete argv.
	 * Builders support transports such as SSH that must quote the final argv.
	 * Ignored when {@link spawn} is provided.
	 */
	command?: string[] | ((agentArgs: string[]) => string[]);
	/**
	 * Spawn the RPC agent over a custom transport instead of a local child process.
	 * Takes precedence over {@link command}.
	 */
	spawn?: (agentArgs: string[]) => RpcAgentProcess | Promise<RpcAgentProcess>;
	/** Working directory for the agent */
	cwd?: string;
	/** Environment variables */
	env?: Record<string, string>;
	/** Provider to use */
	provider?: string;
	/** Model ID to use */
	model?: string;
	/** Session directory for the agent */
	sessionDir?: string;
	/** Additional CLI arguments */
	args?: string[];
	/** Grace period before escalating process termination (default: process utility default, 1000ms) */
	terminationGraceMs?: number;
	/** Custom tools owned by the embedding host and exposed over the RPC transport */
	customTools?: RpcClientCustomTool[];
}

export type ModelInfo = Pick<Model, "provider" | "id" | "contextWindow" | "reasoning" | "thinking">;

export type RpcEventListener = (event: AgentEvent) => void;
export type RpcSessionEventListener = (event: AgentSessionEvent) => void;
export type RpcSubagentLifecycleListener = (payload: RpcSubagentLifecycleFrame["payload"]) => void;
export type RpcSubagentProgressListener = (payload: RpcSubagentProgressFrame["payload"]) => void;
export type RpcSubagentEventListener = (payload: RpcSubagentEventFrame["payload"]) => void;
export type RpcAvailableCommandsUpdateListener = (commands: RpcAvailableSlashCommand[]) => void;
export type RpcPromptResultListener = (result: RpcPromptResultFrame) => void;
export type RpcSessionSettledListener = () => void;
export type RpcLiveListener = (frame: RpcLiveFrame) => void;
export type RpcDictationListener = (frame: RpcDictationFrame) => void;

export interface RpcClientToolContext<TDetails = unknown> {
	toolCallId: string;
	signal: AbortSignal;
	sendUpdate(partialResult: RpcClientToolResult<TDetails>): void;
}

export type RpcClientToolResult<TDetails = unknown> = AgentToolResult<TDetails> | string;

export interface RpcClientCustomTool<
	TParams extends Record<string, unknown> = Record<string, unknown>,
	TDetails = unknown,
> extends Omit<RpcHostToolDefinition, "parameters"> {
	parameters: Record<string, unknown>;
	execute(
		params: TParams,
		context: RpcClientToolContext<TDetails>,
	): Promise<RpcClientToolResult<TDetails>> | RpcClientToolResult<TDetails>;
}

export function defineRpcClientTool<
	TParams extends Record<string, unknown> = Record<string, unknown>,
	TDetails = unknown,
>(tool: RpcClientCustomTool<TParams, TDetails>): RpcClientCustomTool<TParams, TDetails> {
	return tool;
}

const agentEventTypes = new Set<AgentEvent["type"]>([
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_stream_update",
	"tool_execution_end",
]);

const sessionEventTypes = new Set<AgentSessionEvent["type"]>([
	...agentEventTypes,
	"auto_compaction_start",
	"auto_compaction_end",
	"manual_compaction_start",
	"manual_compaction_end",
	"auto_retry_start",
	"auto_retry_end",
	"cache_warming_start",
	"cache_warming_end",
	"retry_fallback_applied",
	"retry_fallback_succeeded",
	"ttsr_triggered",
	"todo_reminder",
	"todo_auto_clear",
	"irc_message",
	"notice",
	"thinking_level_changed",
	"model_changed",
	"goal_updated",
	"queue_update",
	"user_wait_start",
	"user_wait_end",
]);

function isRpcResponse(value: unknown): value is RpcResponse {
	if (!isRecord(value)) return false;
	if (value.type !== "response") return false;
	if (typeof value.command !== "string") return false;
	if (typeof value.success !== "boolean") return false;
	if (value.id !== undefined && typeof value.id !== "string") return false;
	if (value.success === false) {
		return typeof value.error === "string";
	}
	return true;
}

function supportsRpcProtocolV2(value: Record<string, unknown>): boolean {
	return (
		value.type === "ready" &&
		Array.isArray(value.supportedProtocolVersions) &&
		value.supportedProtocolVersions.includes(2) &&
		value.maxFrameBytes === MAX_RPC_FRAME_BYTES &&
		value.maxReassembledFrameBytes === MAX_RPC_REASSEMBLED_BYTES
	);
}

function isAgentEvent(value: unknown): value is AgentEvent {
	if (!isRecord(value)) return false;
	const type = value.type;
	if (typeof type !== "string") return false;
	return agentEventTypes.has(type as AgentEvent["type"]);
}

function isAgentSessionEvent(value: unknown): value is AgentSessionEvent {
	if (!isRecord(value)) return false;
	const type = value.type;
	if (typeof type !== "string") return false;
	return sessionEventTypes.has(type as AgentSessionEvent["type"]);
}

function isRpcSubagentLifecycleFrame(value: unknown): value is RpcSubagentLifecycleFrame {
	if (!isRecord(value)) return false;
	return value.type === "subagent_lifecycle" && isRecord(value.payload);
}

function isRpcSubagentProgressFrame(value: unknown): value is RpcSubagentProgressFrame {
	if (!isRecord(value)) return false;
	return value.type === "subagent_progress" && isRecord(value.payload);
}

function isRpcSubagentEventFrame(value: unknown): value is RpcSubagentEventFrame {
	if (!isRecord(value)) return false;
	return value.type === "subagent_event" && isRecord(value.payload);
}

function isRpcPromptResultFrame(value: unknown): value is RpcPromptResultFrame {
	if (!isRecord(value)) return false;
	return value.type === "prompt_result" && typeof value.agentInvoked === "boolean";
}

function isRpcSessionSettledFrame(value: unknown): value is RpcSessionSettledFrame {
	return isRecord(value) && value.type === "session_settled";
}

const LIVE_FRAME_TYPES: Record<string, true> = {
	live_phase: true,
	live_levels: true,
	live_transcript: true,
	live_end: true,
};

function isRpcLiveFrame(value: unknown): value is RpcLiveFrame {
	return isRecord(value) && typeof value.type === "string" && Object.hasOwn(LIVE_FRAME_TYPES, value.type);
}

const DICTATION_FRAME_TYPES: Record<string, true> = {
	dictation_state: true,
	dictation_transcript: true,
	dictation_end: true,
};

function isRpcDictationFrame(value: unknown): value is RpcDictationFrame {
	return isRecord(value) && typeof value.type === "string" && Object.hasOwn(DICTATION_FRAME_TYPES, value.type);
}

function isRpcAvailableCommandsUpdateFrame(value: unknown): value is RpcAvailableCommandsUpdateFrame {
	if (!isRecord(value)) return false;
	return value.type === "available_commands_update" && Array.isArray(value.commands);
}

function isRpcBtwDeltaFrame(value: unknown): value is RpcBtwDeltaFrame {
	return (
		isRecord(value) &&
		value.type === "btw_delta" &&
		typeof value.recordId === "string" &&
		typeof value.delta === "string"
	);
}

function isRpcBtwRecordFrame(value: unknown): value is RpcBtwRecordFrame {
	return isRecord(value) && value.type === "btw_record" && isRecord(value.record);
}

function isRpcHostToolCallRequest(value: unknown): value is RpcHostToolCallRequest {
	if (!isRecord(value)) return false;
	return (
		value.type === "host_tool_call" &&
		typeof value.id === "string" &&
		typeof value.toolCallId === "string" &&
		typeof value.toolName === "string" &&
		isRecord(value.arguments)
	);
}

function isRpcHostToolCancelRequest(value: unknown): value is RpcHostToolCancelRequest {
	if (!isRecord(value)) return false;
	return value.type === "host_tool_cancel" && typeof value.id === "string" && typeof value.targetId === "string";
}

function isRpcExtensionUiRequest(value: unknown): value is RpcExtensionUIRequest {
	if (!isRecord(value)) return false;
	return value.type === "extension_ui_request" && typeof value.id === "string" && typeof value.method === "string";
}

function normalizeToolResult<TDetails>(result: RpcClientToolResult<TDetails>): AgentToolResult<TDetails> {
	if (typeof result === "string") {
		return {
			content: [{ type: "text", text: result }],
		};
	}
	return result;
}

/** Failed RPC command; `code` mirrors the server's machine-readable error code when present. */
export class RpcCommandError extends Error {
	constructor(
		message: string,
		readonly command: string,
		readonly code?: string,
	) {
		super(message);
		this.name = "RpcCommandError";
	}
}

/** True when a high-level `getMessages()` drain should discard partial pages and fall back to `get_messages`. */
function isPageFallbackError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error instanceof RpcCommandError && (error.code === "session_busy" || error.code === "stale_cursor"))
		return true;
	return error.message === RPC_MESSAGES_PAGE_BUSY_ERROR || error.message === RPC_MESSAGES_PAGE_STALE_ERROR;
}

// ============================================================================
// Session entries without their `entry_patch` records
// ============================================================================

/**
 * A `get_subagent_messages` reply as {@link RpcClient.getSubagentMessages}
 * returns it: `entry_patch` and `tool_result_prune` records applied within the
 * reply in journal order, and the `entry_patch` records not listed.
 */
export interface RpcSubagentMessagesRead extends RpcSubagentMessagesResult {
	/**
	 * The patches of this reply's `entry_patch` and `tool_result_prune` records
	 * that name an entry not in this reply (one an earlier call returned, or
	 * one no reply returned yet), in file order, as `replayedPatchesOf` gives
	 * them. A caller applies each to the last entry it holds with its `entryId`.
	 */
	entryPatches: EntryPatch[];
	/**
	 * Entries an earlier call returned that hold their values from before the
	 * records again, because an entry of this reply has their id and takes
	 * those records: of the entries that share an id, the records name the
	 * last in the file. Each is the object the earlier call returned, set back
	 * in place (its `message` too); a caller that keeps copies puts each in
	 * place of the last entry it holds with its id, before it adds this
	 * reply's entries.
	 */
	restoredEntries: FileEntry[];
	/**
	 * Ids of entries an earlier call returned that still hold fields of
	 * records an entry of this reply with their id now takes, because the
	 * client could not set them back (it does not hold their values from
	 * before the records) and reading again from byte 0 would come back to
	 * this reply. Empty unless such an entry exists.
	 */
	unrestoredEntryIds: string[];
}

/** The last entry with one id that `getSubagentMessages` returned, when it can set that entry back. */
interface ReturnedEntry {
	/** The entry returned, which took the fields of records an earlier reply held for it. */
	readonly entry: FileEntry;
	/**
	 * A copy of `entry` as the server sent it, before the client set those
	 * fields: no record of its own reply named it, so the server set none.
	 * It is the entry as a read of the whole transcript gives it once a later
	 * entry with its id takes the records.
	 */
	readonly sent: FileEntry;
}

/** What `getSubagentMessages` read of one subagent transcript since its last read from the start. */
interface SubagentReadState {
	/** Each `entry_patch` record it hid, with its parent past records. */
	readonly recordParents: Map<string, string | null>;
	/** The patches of every `entry_patch` and `tool_result_prune` record it read, by the id they name, in file order. */
	readonly records: Map<string, EntryPatch[]>;
	/**
	 * The id of each entry a reply returned. For the last entry with the id, the value says how to set it back
	 * when a later entry with its id takes its records: `undefined` when the client cannot (the server set the
	 * fields of a record on it, or no record named it before it arrived, so a later record reached it through the
	 * caller).
	 */
	readonly returned: Map<string, ReturnedEntry | undefined>;
}

/** Make `entry` hold `sent`'s fields again, in place, keeping its `message` object. */
function setBack(entry: FileEntry, sent: FileEntry): void {
	const target = entry as unknown as Record<string, unknown>;
	const value = sent as unknown as Record<string, unknown>;
	for (const key of Object.keys(target)) if (!Object.hasOwn(value, key)) delete target[key];
	for (const [key, field] of Object.entries(value)) {
		const own = target[key];
		if (key === "message" && isRecord(own) && isRecord(field)) {
			for (const inner of Object.keys(own)) if (!Object.hasOwn(field, inner)) delete own[inner];
			Object.assign(own, field);
		} else {
			target[key] = field;
		}
	}
}

/**
 * The entry that takes the place of `id` once the `entry_patch` records are
 * left out: `id` itself, or the parent of the record it names. Each parent in
 * `recordParents` is already past records, and null for a record at the root
 * or one with no `parentId`.
 */
function pastRecords(id: string | null, recordParents: ReadonlyMap<string, string | null>): string | null {
	if (id === null) return null;
	const parent = recordParents.get(id);
	return parent === undefined ? id : parent;
}

/**
 * `entries`, in file order, without their `entry_patch` records; an entry
 * whose parent is a record takes the record's parent (null for a record with
 * no `parentId`). Adds each record to `recordParents`, which holds the
 * records of earlier reads of the same transcript.
 */
function entriesPastRecords<E extends FileEntry>(
	entries: readonly E[],
	recordParents: Map<string, string | null>,
): E[] {
	const kept: E[] = [];
	for (const entry of entries) {
		if (entry.type !== "session") {
			entry.parentId = pastRecords(entry.parentId, recordParents);
			if (isEntryPatchRecord(entry)) {
				recordParents.set(entry.id, entry.parentId ?? null);
				continue;
			}
		}
		kept.push(entry);
	}
	return kept;
}

/**
 * `tree` without its `entry_patch` record nodes: the children of a record node
 * take its place among its parent's children, and its parent (null for a
 * record with no `parentId`) as their entries' parent; a `leafId` that names a
 * record names that parent. Walks with a stack of its own, as a session tree
 * nests one level for each entry of a chain.
 */
function treePastRecords(
	tree: SessionTreeNode[],
	leafId: string | null,
): { tree: SessionTreeNode[]; leafId: string | null } {
	const recordParents = new Map<string, string | null>();
	const roots: SessionTreeNode[] = [];
	/** Sibling nodes being read, and the list that receives the nodes kept of them. */
	interface Level {
		readonly nodes: readonly SessionTreeNode[];
		index: number;
		readonly into: SessionTreeNode[];
		/** Parent of the nodes, set when they were the children of a record. */
		readonly parentId?: string | null;
	}
	const stack: Level[] = [{ nodes: tree, index: 0, into: roots }];
	while (stack.length > 0) {
		const level = stack[stack.length - 1]!;
		const node = level.nodes[level.index++];
		if (!node) {
			stack.pop();
			continue;
		}
		const entry = node.entry;
		if (level.parentId !== undefined) entry.parentId = level.parentId;
		if (isEntryPatchRecord(entry)) {
			const parentId = entry.parentId ?? null;
			recordParents.set(entry.id, parentId);
			stack.push({ nodes: node.children, index: 0, into: level.into, parentId });
			continue;
		}
		level.into.push(node);
		const children = node.children;
		node.children = [];
		stack.push({ nodes: children, index: 0, into: node.children });
	}
	return { tree: roots, leafId: pastRecords(leafId, recordParents) };
}

// ============================================================================
// RPC Client
// ============================================================================

export class RpcClient {
	#process: RpcAgentProcess | null = null;
	#reaping: Promise<void> | null = null;
	#eventListeners: RpcEventListener[] = [];
	#sessionEventListeners: RpcSessionEventListener[] = [];
	#subagentLifecycleListeners = new Set<RpcSubagentLifecycleListener>();
	#subagentProgressListeners = new Set<RpcSubagentProgressListener>();
	#subagentEventListeners = new Set<RpcSubagentEventListener>();
	#availableCommandsUpdateListeners = new Set<RpcAvailableCommandsUpdateListener>();
	#btwDeltaListeners = new Set<(frame: RpcBtwDeltaFrame) => void>();
	#btwRecordListeners = new Set<(record: RpcBtwHistoryRecord) => void>();
	#promptResultListeners = new Set<RpcPromptResultListener>();
	#sessionSettledListeners = new Set<RpcSessionSettledListener>();
	#liveListeners = new Set<RpcLiveListener>();
	#dictationListeners = new Set<RpcDictationListener>();
	/** `promptAndWait` completions keyed by request id; registered before the prompt is sent. */
	#promptResultWaiters = new Map<string, (result: RpcPromptResultFrame) => void>();
	/** Same-id failures that arrive after the success ack removed the pending request. */
	#promptErrorWaiters = new Map<string, (error: Error) => void>();
	#pendingRequests: Map<string, { resolve: (response: RpcResponse) => void; reject: (error: Error) => void }> =
		new Map();
	#customTools: RpcClientCustomTool[] = [];
	#pendingHostToolCalls = new Map<string, { controller: AbortController }>();
	#requestId = 0;
	#protocolVersion: RpcProtocolVersion = 1;
	#supportsBashExcludeFromContext = false;
	#extensionUiListeners: Set<(req: RpcExtensionUIRequest) => void> = new Set();
	#abortController = new AbortController();
	/** Each `entry_patch` record `getEntries` read since its last read of the whole history, with its parent past records. */
	readonly #entryRecordParents = new Map<string, string | null>();
	/** For each subagent transcript `getSubagentMessages` read, by session file: what it read since its last read from the start. */
	readonly #subagentReads = new Map<string, SubagentReadState>();
	readonly #subagentProjectionRevisions = new Map<string, string>();
	/**
	 * Per session file, the `nextByte` of the reply that made `getSubagentMessages` read the transcript again from
	 * byte 0 because it could not set back an earlier entry (see {@link SubagentReadState.returned}). A reply that
	 * starts before it lies in bytes that read covered: reading again would come back to the same reply.
	 */
	readonly #subagentRereadThrough = new Map<string, number>();

	constructor(private options: RpcClientOptions = {}) {
		this.#customTools = [...(options.customTools ?? [])];
	}

	/**
	 * Start the RPC agent process.
	 *
	 * Safe to call again after {@link stop} on the same instance: a fresh
	 * {@link AbortController} is minted for each start, and any failure after
	 * the child spawn kills the child and clears internal state so callers may
	 * retry without leaking processes.
	 */
	async start(): Promise<void> {
		await this.#reaping;
		if (this.#process) {
			throw new Error("Client already started");
		}

		// Mint a fresh controller so a previous stop()'s abort does not
		// short-circuit the new stdout reader (issue #4079).
		this.#abortController = new AbortController();
		this.#protocolVersion = 1;
		this.#supportsBashExcludeFromContext = false;

		const cliPath = this.options.cliPath ?? "dist/cli.js";
		const args = ["--mode", "rpc"];

		if (this.options.provider) {
			args.push("--provider", this.options.provider);
		}
		if (this.options.model) {
			args.push("--model", this.options.model);
		}
		if (this.options.sessionDir) {
			args.push("--session-dir", this.options.sessionDir);
		}
		if (this.options.args) {
			args.push(...this.options.args);
		}
		const child = this.options.spawn
			? await this.options.spawn(args)
			: ptree.spawn(
					typeof this.options.command === "function"
						? this.options.command(args)
						: [...(this.options.command ?? ["bun", cliPath]), ...args],
					{
						cwd: this.options.cwd,
						env: { ...Bun.env, ...this.options.env },
						stdin: "pipe",
					},
				);
		this.#process = child;

		// Wait for the "ready" signal or process exit
		const { promise: readyPromise, resolve: readyResolve, reject: readyReject } = Promise.withResolvers<void>();
		let readySettled = false;
		let protocolV2Supported = false;
		let protocolV2Enabled = false;
		const frameDecoder = new RpcFrameDecoder();

		const reapAfterOutputFailure = async (error: Error) => {
			if (this.#process !== child) return;

			this.#process = null;
			this.#abortController.abort(error);
			this.#rejectPromptWaiters(error);
			const pendingRequests = Array.from(this.#pendingRequests.values());
			this.#pendingRequests.clear();
			for (const pendingCall of this.#pendingHostToolCalls.values()) pendingCall.controller.abort(error);
			this.#pendingHostToolCalls.clear();

			try {
				child.kill(undefined, this.options.terminationGraceMs);
			} catch {
				// The process may already have exited.
			}
			await this.#waitForExit(child);
			for (const request of pendingRequests) request.reject(error);
		};

		// Process lines in background, intercepting the ready signal.
		const lines = readJsonl(child.stdout, this.#abortController.signal);
		void (async () => {
			for await (const line of lines) {
				if (!readySettled && isRecord(line) && line.type === "ready") {
					protocolV2Supported = supportsRpcProtocolV2(line);
					this.#supportsBashExcludeFromContext = line.supportsBashExcludeFromContext === true;
					readySettled = true;
					readyResolve();
					continue;
				}
				if (isRecord(line) && line.type === "rpc_chunk" && !protocolV2Enabled)
					throw new Error("RPC chunk received before protocol negotiation");
				const decoded = frameDecoder.push(line);
				if (decoded) this.#handleLine(decoded);
			}
			// A closed stdout is terminal even if the child remains alive. Startup
			// failures are reaped by the readyPromise catch below; established
			// workers are reaped here so pending requests cannot hang indefinitely.
			if (!readySettled) {
				// Stdout can close before the exit reaper finishes draining stderr.
				// child.exited settles only after the stderr tail is complete (for
				// nonzero exits), so give it a bounded head start: the exit watcher
				// below was registered first and rejects with the real stderr text
				// instead of an empty "Stderr:" (flaked under full-suite load).
				await Promise.race([child.exited.catch(() => {}), Bun.sleep(250)]);
				if (readySettled) return;
				readySettled = true;
				readyReject(new Error(`Agent output stream ended before ready. Stderr: ${child.peekStderr()}`));
				return;
			}
			const exitResult = await Promise.race([
				child.exited.then(
					exitCode => ({ exitCode }),
					cause => ({ cause }),
				),
				Bun.sleep(100).then(() => null),
			]);
			const error =
				exitResult === null
					? new Error(`Agent output stream ended unexpectedly. Stderr: ${child.peekStderr()}`)
					: "exitCode" in exitResult
						? new Error(`Agent process exited with code ${exitResult.exitCode}. Stderr: ${child.peekStderr()}`)
						: new Error(`Agent output stream ended. Stderr: ${child.peekStderr()}`, {
								cause: exitResult.cause,
							});
			await reapAfterOutputFailure(error);
		})().catch(async (cause: unknown) => {
			const error = toError(cause);
			if (!readySettled) {
				readySettled = true;
				readyReject(error);
				return;
			}
			await reapAfterOutputFailure(new Error(`Agent output reader failed: ${error.message}`, { cause: error }));
		});

		// Also race against process exit (in case stdout closes before we read it)
		void child.exited.then(
			(exitCode: number) => {
				if (readySettled) return;
				readySettled = true;
				readyReject(new Error(`Agent process exited with code ${exitCode}. Stderr: ${child.peekStderr()}`));
			},
			(err: Error) => {
				// Killed or reaped without an exit code (e.g. stop() during
				// startup); surface it instead of leaking an unhandled rejection.
				if (readySettled) return;
				readySettled = true;
				readyReject(new Error(`Agent process exited before ready. Stderr: ${child.peekStderr()}`, { cause: err }));
			},
		);

		// Timeout to prevent hanging forever
		const readyTimeout = this.#startTimeout(30000, () => {
			if (readySettled) return;
			readySettled = true;
			readyReject(new Error(`Timeout waiting for agent to become ready. Stderr: ${child.peekStderr()}`));
		});

		try {
			await readyPromise;
			if (protocolV2Supported) {
				protocolV2Enabled = true;
				const response = await this.#send({ type: "negotiate_protocol", protocolVersion: 2 });
				if (
					!response.success ||
					response.command !== "negotiate_protocol" ||
					!isRecord(response.data) ||
					response.data.protocolVersion !== 2
				)
					throw new Error("RPC protocol v2 negotiation failed");
				this.#protocolVersion = 2;
			}
			if (this.#customTools.length > 0) {
				await this.setCustomTools(this.#customTools);
			}
		} catch (cause) {
			// Startup failed after spawning the child. Reap it before returning
			// so a retry cannot inherit a live worker or its session lock.
			const error = toError(cause);
			await reapAfterOutputFailure(error);
			throw cause;
		} finally {
			clearTimeout(readyTimeout);
		}
	}

	/**
	 * Stop the RPC agent process.
	 */
	stop(): Promise<void> {
		if (!this.#process) return this.#reaping ?? Promise.resolve();

		const error = new Error("Client stopped");
		const child = this.#process;
		try {
			child.kill(undefined, this.options.terminationGraceMs);
		} catch {
			// The process may already have exited; client state below must still be cleared.
		}
		this.#abortController.abort(error);
		this.#process = null;
		this.#rejectPromptWaiters(error);
		for (const request of this.#pendingRequests.values()) request.reject(error);
		this.#pendingRequests.clear();
		for (const pendingCall of this.#pendingHostToolCalls.values()) {
			pendingCall.controller.abort(error);
		}
		this.#pendingHostToolCalls.clear();
		return this.#waitForExit(child);
	}

	/** Fail prompts that were acknowledged but whose `prompt_result` can no longer arrive. */
	#rejectPromptWaiters(error: Error): void {
		for (const [id, reject] of this.#promptErrorWaiters) {
			// Still-unacknowledged prompts fail through their pending request instead.
			if (!this.#pendingRequests.has(id)) reject(error);
		}
		this.#promptErrorWaiters.clear();
		this.#promptResultWaiters.clear();
	}

	/**
	 * Stop the RPC agent process and clean up resources.
	 */
	[Symbol.dispose](): void {
		void this.stop();
	}

	#waitForExit(child: RpcAgentProcess): Promise<void> {
		const reaping = child.exited.then(
			() => {},
			() => {},
		);
		this.#reaping = reaping;
		void reaping.then(() => {
			if (this.#reaping === reaping) this.#reaping = null;
		});
		return reaping;
	}

	/**
	 * Subscribe to agent events: the agent loop's turn, message and tool execution events ({@link AgentEvent}), and
	 * nothing else. No session-specific event comes here: no `notice`, no model, thinking level, compaction, retry or
	 * queue event; {@link onSessionEvent} carries those.
	 *
	 * A step that failed after a session transition committed is not an event on either listener: the transition
	 * command's own response carries it, in `failuresAfterCommit`.
	 */
	onEvent(listener: RpcEventListener): () => void {
		this.#eventListeners.push(listener);
		return () => {
			const index = this.#eventListeners.indexOf(listener);
			if (index !== -1) {
				this.#eventListeners.splice(index, 1);
			}
		};
	}

	/**
	 * Subscribe to all top-level session events: the agent events {@link onEvent} delivers, and the session's own
	 * (notices, model and thinking level changes, compaction, retries, queue updates).
	 *
	 * A step that failed after a transition this client asked for (`new_session`, `switch_session`, `open_session`,
	 * `branch`, `fork`, `navigate_tree`, `handoff`) is not a notice here: the command's response carries it, in
	 * `failuresAfterCommit`. A transition an extension starts has no response, so its failures still arrive here as
	 * `error` notices.
	 */
	onSessionEvent(listener: RpcSessionEventListener): () => void {
		this.#sessionEventListeners.push(listener);
		return () => {
			const index = this.#sessionEventListeners.indexOf(listener);
			if (index !== -1) {
				this.#sessionEventListeners.splice(index, 1);
			}
		};
	}

	/**
	 * Subscribe to subagent lifecycle frames after setSubagentSubscription("progress" | "events").
	 */
	onSubagentLifecycle(listener: RpcSubagentLifecycleListener): () => void {
		this.#subagentLifecycleListeners.add(listener);
		return () => this.#subagentLifecycleListeners.delete(listener);
	}

	/**
	 * Subscribe to aggregated subagent progress frames after setSubagentSubscription("progress" | "events").
	 */
	onSubagentProgress(listener: RpcSubagentProgressListener): () => void {
		this.#subagentProgressListeners.add(listener);
		return () => this.#subagentProgressListeners.delete(listener);
	}

	/**
	 * Subscribe to raw subagent session events. Call setSubagentSubscription(\"events\") to enable them server-side.
	 */
	onSubagentEvent(listener: RpcSubagentEventListener): () => void {
		this.#subagentEventListeners.add(listener);
		return () => this.#subagentEventListeners.delete(listener);
	}

	/**
	 * Subscribe to slash-command availability updates emitted by the RPC server.
	 */
	onAvailableCommandsUpdate(listener: RpcAvailableCommandsUpdateListener): () => void {
		this.#availableCommandsUpdateListeners.add(listener);
		return () => this.#availableCommandsUpdateListeners.delete(listener);
	}

	/** Subscribe to `btw_delta` frames: text appended to the running side question's answer. */
	onBtwDelta(listener: (frame: RpcBtwDeltaFrame) => void): () => void {
		this.#btwDeltaListeners.add(listener);
		return () => this.#btwDeltaListeners.delete(listener);
	}

	/** Subscribe to `btw_record` frames: a side question's full record on every lifecycle change. */
	onBtwRecord(listener: (record: RpcBtwHistoryRecord) => void): () => void {
		this.#btwRecordListeners.add(listener);
		return () => this.#btwRecordListeners.delete(listener);
	}

	/** Subscribe to `prompt_result` frames: the terminal outcome of each prompt, correlated by request id. */
	onPromptResult(listener: RpcPromptResultListener): () => void {
		this.#promptResultListeners.add(listener);
		return () => {
			this.#promptResultListeners.delete(listener);
		};
	}

	/**
	 * Subscribe to `session_settled`: the session is done — the agent yielded and no
	 * background work remains that could inject messages and wake it again.
	 */
	onSessionSettled(listener: RpcSessionSettledListener): () => void {
		this.#sessionSettledListeners.add(listener);
		return () => {
			this.#sessionSettledListeners.delete(listener);
		};
	}

	/** Subscribe to live voice frames: `live_phase`, `live_levels`, `live_transcript`, `live_end`. */
	onLive(listener: RpcLiveListener): () => void {
		this.#liveListeners.add(listener);
		return () => {
			this.#liveListeners.delete(listener);
		};
	}

	/** Subscribe to draft-only dictation state, full preview, and terminal frames. */
	onDictation(listener: RpcDictationListener): () => void {
		this.#dictationListeners.add(listener);
		return () => {
			this.#dictationListeners.delete(listener);
		};
	}

	/**
	 * Get collected stderr output (useful for debugging).
	 */
	getStderr(): string {
		return this.#process?.peekStderr() ?? "";
	}

	#startTimeout(timeoutMs: number, onTimeout: () => void): NodeJS.Timeout {
		const timer = setTimeout(onTimeout, timeoutMs);
		timer.unref();
		return timer;
	}

	// =========================================================================
	// Command Methods
	// =========================================================================

	/**
	 * Send a prompt to the agent.
	 * Returns the request id once the message is admitted (dispatched, queued via
	 * `streamingBehavior` while the agent is busy, or routed to an extension command);
	 * use onEvent() to receive streaming events and onPromptResult() to observe its
	 * completion under that id.
	 */
	async prompt(message: string, images?: ImageContent[], streamingBehavior?: "steer" | "followUp"): Promise<string> {
		const response = await this.#send({ type: "prompt", message, images, streamingBehavior });
		this.#getData(response);
		return response.id ?? "";
	}

	/**
	 * Queue a steering message to interrupt the agent mid-run.
	 */
	async steer(message: string, images?: ImageContent[]): Promise<void> {
		await this.#send({ type: "steer", message, images });
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 */
	async followUp(message: string, images?: ImageContent[]): Promise<void> {
		await this.#send({ type: "follow_up", message, images });
	}

	/**
	 * Remove the first matching user message and its companions from one pending queue.
	 * A removed message's images are returned for restoring it to an editor.
	 */
	async removeQueuedMessage(message: string, queue: "steering" | "followUp"): Promise<RpcRemoveQueuedMessageResult> {
		const response = await this.#send({ type: "remove_queued_message", message, queue });
		return this.#getData(response);
	}

	/**
	 * Move the first matching queued follow-up into steering.
	 * A missing target returns false; retrying may promote another occurrence.
	 */
	async promoteQueuedMessage(message: string): Promise<{ promoted: boolean }> {
		const response = await this.#send({ type: "promote_queued_message", message });
		return this.#getData(response);
	}

	/**
	 * Abort current operation.
	 */
	async abort(): Promise<void> {
		await this.#send({ type: "abort" });
	}

	/**
	 * Abort current operation and immediately start a new turn with the given message.
	 */
	async abortAndPrompt(message: string, images?: ImageContent[]): Promise<void> {
		await this.#send({ type: "abort_and_prompt", message, images });
	}

	/**
	 * Withdraw queued user steering/follow-up messages, then abort (the TUI Esc path).
	 * Returns the withdrawn messages so the caller can restore them to its editor.
	 */
	async abortAndRestoreQueue(): Promise<RpcAbortAndRestoreQueueResult> {
		const response = await this.#send({ type: "abort_and_restore_queue" });
		return this.#getData(response);
	}

	/**
	 * Continue the newest session in `sessionDir`, or start a fresh one there.
	 * Lets a pre-spawned process bind to a host-keyed conversation. With `model`,
	 * the session uses it instead of its saved model; otherwise a saved model that
	 * cannot be restored rejects with `Could not restore model <provider/id>`.
	 * The model of a fresh session is selected after it is started: a selection
	 * that fails leaves it open and is reported in `failuresAfterCommit`.
	 */
	async openSession(sessionDir: string, model?: { provider: string; modelId: string }): Promise<RpcOpenSessionResult> {
		const response = await this.#send({ type: "open_session", sessionDir, ...model });
		return this.#getData(response);
	}

	/**
	 * Forward only the listed session event types (`null` forwards all).
	 * Responses, prompt results, and UI/host frames are never filtered.
	 */
	async setEventFilter(events: string[] | null): Promise<string[] | null> {
		const response = await this.#send({ type: "set_event_filter", events });
		return this.#getData<{ events: string[] | null }>(response).events;
	}

	/**
	 * Start a new session, optionally with parent tracking.
	 * @param parentSession - Optional parent session path for lineage tracking
	 * @returns Object with `cancelled: true` if an extension cancelled the new session, and the steps that failed after
	 *   it started in `failuresAfterCommit`
	 */
	async newSession(parentSession?: string): Promise<RpcSessionChangeData> {
		const response = await this.#send({ type: "new_session", parentSession });
		return this.#getData(response);
	}

	/**
	 * Get current session state.
	 */
	async getState(): Promise<RpcSessionState> {
		const response = await this.#send({ type: "get_state" });
		const state = this.#getData<RpcSessionState>(response);
		return {
			...state,
			fastModeEnabled: state.fastModeEnabled === true,
			fastModeActive: state.fastModeActive === true,
			slowModeSupported: state.slowModeSupported === true,
			slowModeEnabled: state.slowModeEnabled === true,
			goal: state.goal ?? null,
			tokensPerSecond:
				typeof state.tokensPerSecond === "number" && Number.isFinite(state.tokensPerSecond)
					? state.tokensPerSecond
					: null,
		};
	}

	/**
	 * Enable or disable fast mode for the active model family.
	 */
	async setFastMode(enabled: boolean): Promise<{ enabled: boolean; active: boolean }> {
		const response = await this.#send({ type: "set_fast_mode", enabled });
		return this.#getData(response);
	}

	/**
	 * Enable or disable `/slow` for the active model: the flex tier for this
	 * session on OpenAI/Google, or the persisted Claude low-priority setting
	 * (`providers.anthropic.slowMode`) on Anthropic.
	 */
	async setSlowMode(enabled: boolean): Promise<boolean> {
		const response = await this.#send({ type: "set_slow_mode", enabled });
		return this.#getData<{ enabled: boolean }>(response).enabled;
	}

	/**
	 * Read or change goal mode. `get` never mutates or starts a turn; `create`/`resume`
	 * start a turn only when the server enables `goal.continuationModes: ["rpc"]`.
	 */
	async goal(op: RpcGoalOp, options?: { objective?: string; tokenBudget?: number }): Promise<RpcGoalResult> {
		const response = await this.#send({
			type: "goal",
			op,
			objective: options?.objective,
			token_budget: options?.tokenBudget,
		});
		return this.#getData(response);
	}

	/**
	 * Start a GPT live voice session bound to this session; resolves once it is connected
	 * and recording, with the voice in use (none with `live.provider: openai`). `instructions`
	 * replaces the bundled live prompt (Handlebars: `{{username}}`, `{{firstName}}`). Frames
	 * arrive through {@link onLive}.
	 */
	async liveStart(options?: { voice?: string; instructions?: string }): Promise<{ voice?: string }> {
		const response = await this.#send({
			type: "live_start",
			voice: options?.voice,
			instructions: options?.instructions,
		});
		return this.#getData(response);
	}

	/**
	 * Start a GPT live voice session whose audio runs on the caller's own WebRTC peer
	 * (one Opus audio track plus an `oai-events` data channel). Send the peer's SDP offer and
	 * apply the returned answer; omp keeps signaling, delegation and transcripts, and opens
	 * no host microphone or speaker. Frames arrive through {@link onLive}; `live_levels` are not sent.
	 */
	async liveConnect(
		sdpOffer: string,
		options?: { voice?: string; instructions?: string },
	): Promise<{ voice?: string; sdpAnswer: string }> {
		const response = await this.#send({
			type: "live_connect",
			sdpOffer,
			voice: options?.voice,
			instructions: options?.instructions,
		});
		return this.#getData(response);
	}

	/** Stop the live voice session, if any; resolves once it has stopped. */
	async liveStop(): Promise<void> {
		const response = await this.#send({ type: "live_stop" });
		this.#getData(response);
	}

	/** Set microphone mute, or toggle it when `muted` is omitted. Fails without an active session. */
	async liveMute(muted?: boolean): Promise<{ muted: boolean }> {
		const response = await this.#send({ type: "live_mute", muted });
		return this.#getData(response);
	}

	/**
	 * Start draft-only dictation; resolves once recording, with frames delivered to onDictation.
	 * The deadline defaults to 10 minutes for cold model initialization. A timeout does not
	 * cancel the server operation; call dictationStop() to stop a pending or active capture.
	 */
	async dictationStart(captureId: string, timeoutMs = 600_000): Promise<void> {
		const response = await this.#send({ type: "dictation_start", captureId }, timeoutMs);
		this.#getData(response);
	}

	/**
	 * Stop and flush dictation, returning the accumulated draft. The deadline defaults to
	 * 10 minutes for transcription; a timeout does not cancel the server operation, and
	 * its terminal transcript can still be received via onDictation().
	 */
	async dictationStop(timeoutMs = 600_000): Promise<{ text: string }> {
		const response = await this.#send({ type: "dictation_stop" }, timeoutMs);
		return this.#getData(response);
	}

	/**
	 * Configure subagent frames emitted by the RPC server. Servers default to "off".
	 * "progress" emits lifecycle/progress frames; "events" additionally emits raw subagent session events.
	 */
	async setSubagentSubscription(level: RpcSubagentSubscriptionLevel): Promise<RpcSubagentSubscriptionLevel> {
		const response = await this.#send({ type: "set_subagent_subscription", level });
		return this.#getData<{ level: RpcSubagentSubscriptionLevel }>(response).level;
	}

	/**
	 * Return the RPC server's current subagent snapshot.
	 */
	async getSubagents(): Promise<RpcSubagentSnapshot[]> {
		const response = await this.#send({ type: "get_subagents" });
		return this.#getData<{ subagents: RpcSubagentSnapshot[] }>(response).subagents;
	}

	/**
	 * Read persisted transcript entries for a tracked subagent session, from
	 * `fromByte` (pass the last reply's `nextByte`).
	 *
	 * The server reads the transcript file in windows. The `entry_patch`
	 * records of this reply apply to its entries, as the server applies them,
	 * and are not listed; an entry whose parent is a record takes the record's
	 * parent, also for a record an earlier call returned from the same session
	 * file since its last read from the start (`fromByte` 0, or `reset`). For
	 * that the client keeps the id and parent of each record it hid, per
	 * session file. `messages` are the `message` objects of `entries`. A patch
	 * or prune that names an entry not in this reply is listed in
	 * `entryPatches`, in file order, a prune as the patch that blanks the
	 * result (`replayedPatchesOf`): a caller that holds the entries of earlier
	 * calls applies each patch, in order, to the last entry it holds with its
	 * `entryId` when `entryAcceptsPatch(entry, patch)` holds, with
	 * `setPatchedFields(entry, patch)`, both from
	 * `@oh-my-pi/pi-utils/entry-patches`. That changes the entry in place, and
	 * its `message`, the object earlier calls returned in `messages`, with it.
	 *
	 * The client keeps, per session file, the patches of every record it read
	 * since its last read from the start, by the id they name, so the entries
	 * come out as a read of the transcript up to `nextByte` gives them: of the
	 * entries that share an id, the records name the last in the file. A
	 * record can lie before the entry it names, and a window read can end
	 * between them: its patches are listed too, and set on that entry, before
	 * the records of the entry's own reply, when a reply returns it. When a
	 * reply returns an entry with the id of an entry an earlier call returned
	 * and records named that id before, the client sets those records' fields
	 * on the new entry, and sets the earlier entry back to its values from
	 * before the records, in place, listing it in `restoredEntries`. It can do
	 * that only for an earlier entry whose records it set itself, records
	 * read in an earlier reply than the entry. Otherwise (the server set them,
	 * or the caller did from `entryPatches`) it reads the transcript again
	 * from byte 0 and returns that read with `reset`, so the caller drops what
	 * it read before; a server window holds every entry and record it read
	 * with their effects. When the read again would come back to this reply
	 * (the earlier entry and a record lie in one server window and the later
	 * entry in a later one, in a transcript longer than one window), it does
	 * not read again and lists the earlier entry's id in `unrestoredEntryIds`.
	 * A patch whose target never arrives stays listed. A read from the start
	 * (`fromByte` 0, or `reset`) drops what the client kept for the file.
	 */
	async getSubagentMessages(selector: {
		subagentId?: string;
		sessionFile?: string;
		fromByte?: number;
		projectionRevision?: string;
	}): Promise<RpcSubagentMessagesRead> {
		const priorProjection =
			selector.projectionRevision ??
			(selector.sessionFile === undefined ? undefined : this.#subagentProjectionRevisions.get(selector.sessionFile));
		const response = await this.#send({
			type: "get_subagent_messages",
			subagentId: selector.subagentId,
			sessionFile: selector.sessionFile,
			fromByte: selector.fromByte,
			projectionRevision: selector.fromByte ? priorProjection : undefined,
		});
		let read = this.#getData<RpcSubagentMessagesResult>(response);
		// The server read the transcript again from its start: offsets of earlier reads no longer apply.
		if (read.reset) this.#subagentRereadThrough.delete(read.sessionFile);
		if (read.projectionRevision !== undefined) {
			const prior = this.#subagentProjectionRevisions.get(read.sessionFile);
			if (!read.reset && read.fromByte > 0 && prior !== undefined && prior !== read.projectionRevision) {
				read = await this.#readSubagentTranscriptAgain(read.sessionFile);
			}
			if (read.projectionRevision !== undefined) {
				this.#subagentProjectionRevisions.set(read.sessionFile, read.projectionRevision);
			}
		}
		const taken = this.#takeSubagentWindow(read);
		if (taken.unrestoredEntryIds.length === 0) return taken;
		if (read.fromByte < (this.#subagentRereadThrough.get(read.sessionFile) ?? 0)) return taken;
		this.#subagentRereadThrough.set(read.sessionFile, read.nextByte);
		const again = await this.#readSubagentTranscriptAgain(read.sessionFile);
		if (again.projectionRevision !== undefined) {
			this.#subagentProjectionRevisions.set(again.sessionFile, again.projectionRevision);
		}
		return this.#takeSubagentWindow(again);
	}

	/** Read `sessionFile` from byte 0 again, for a caller that drops what it read before: the reply carries `reset`. */
	async #readSubagentTranscriptAgain(sessionFile: string): Promise<RpcSubagentMessagesResult> {
		const response = await this.#send({ type: "get_subagent_messages", sessionFile, fromByte: 0 });
		return { ...this.#getData<RpcSubagentMessagesResult>(response), reset: true };
	}

	/**
	 * Apply to `read`'s entries the records earlier replies of its session file read that name them, set back the
	 * earlier entries those records leave, and keep this reply's records and entries for the replies after it.
	 */
	#takeSubagentWindow(read: RpcSubagentMessagesResult): RpcSubagentMessagesRead {
		let state = this.#subagentReads.get(read.sessionFile);
		if (state === undefined || read.fromByte === 0 || read.reset) {
			state = { recordParents: new Map(), records: new Map(), returned: new Map() };
			this.#subagentReads.set(read.sessionFile, state);
		}
		// A current server projected the complete journal before it selected this window.
		const projected =
			read.projectionRevision === undefined ? applyRecordsForReader(read.entries, { window: true }) : read.entries;
		const targets = new Map<string, SessionEntry>();
		for (const entry of projected) {
			if (entry.type === "session") continue;
			// Of two entries of this reply with one id, the later is the one a record names.
			targets.set(entry.id, entry);
		}
		// This reply's records, which the server applied to the entries of this reply they name.
		const own: EntryPatch[] = [];
		for (const entry of projected) {
			if (!isReplayedRecord(entry)) continue;
			for (const patch of replayedPatchesOf(entry) ?? []) {
				if (patch.entry !== undefined || patch.message !== undefined) own.push(patch);
			}
		}
		const named = new Set(own.map(patch => patch.entryId));
		const restoredEntries: FileEntry[] = [];
		const unrestoredEntryIds: string[] = [];
		const sent = new Map<string, SessionEntry>();
		for (const [id, target] of targets) {
			const earlier = state.records.get(id);
			if (earlier === undefined) continue;
			if (state.returned.has(id)) {
				// The records of earlier replies name this entry now, not the one an earlier call returned.
				const returned = state.returned.get(id);
				if (returned === undefined) {
					unrestoredEntryIds.push(id);
				} else {
					setBack(returned.entry, returned.sent);
					restoredEntries.push(returned.entry);
				}
			}
			if (!named.has(id)) sent.set(id, structuredClone(target));
			for (const patch of earlier) if (entryAcceptsPatch(target, patch)) setPatchedFields(target, patch);
		}
		// This reply's own records lie after those: they set their fields again over them.
		for (const patch of own) {
			if (!state.records.has(patch.entryId)) continue;
			const target = targets.get(patch.entryId);
			if (target !== undefined && entryAcceptsPatch(target, patch)) setPatchedFields(target, patch);
		}
		const entryPatches: EntryPatch[] = [];
		for (const patch of own) {
			if (!targets.has(patch.entryId)) entryPatches.push(patch);
			const kept = state.records.get(patch.entryId);
			if (kept) kept.push(patch);
			else state.records.set(patch.entryId, [patch]);
		}
		const entries = entriesPastRecords(projected, state.recordParents);
		for (const [id, target] of targets) {
			const copy = sent.get(id);
			if (copy) copy.parentId = target.parentId;
			state.returned.set(id, copy ? { entry: target, sent: copy } : undefined);
		}
		return {
			...read,
			entries,
			messages: entries.flatMap(entry => {
				const message = transcriptMessageForReader(entry);
				return message ? [message.message] : [];
			}),
			entryPatches,
			restoredEntries,
			unrestoredEntryIds,
		};
	}

	/**
	 * Cancel one running subagent (foreground or background) without aborting
	 * the session. Resolves `false` when the subagent is unknown or already
	 * finished.
	 */
	async cancelSubagent(subagentId: string): Promise<boolean> {
		const response = await this.#send({ type: "cancel_subagent", subagentId });
		return this.#getData<{ cancelled: boolean }>(response).cancelled;
	}

	/**
	 * Send a message to a running subagent as its user. A mid-turn subagent is
	 * steered the same way Agent Hub chat does, at its next step boundary, and
	 * the answer comes once the message is queued into that turn. One between
	 * turns takes it as a next-run steer, which waits on the subagent's queue:
	 * the answer comes when the subagent's next run takes the message, which can
	 * be much later, or as an error once its run ends or the RPC session shuts
	 * down first (the message is then taken back off the queue). Rejects when the
	 * subagent is not running, or the message is refused or never delivered.
	 *
	 * No client-side timeout applies unless `options.timeoutMs` sets one; the
	 * request still rejects once the RPC process exits or the client stops. A
	 * timeout ends only this wait: a message held for the next run stays queued.
	 */
	async steerSubagent(subagentId: string, message: string, options?: { timeoutMs?: number }): Promise<void> {
		this.#getData(await this.#send({ type: "steer_subagent", subagentId, message }, options?.timeoutMs ?? null));
	}

	/**
	 * Set model by provider and ID.
	 */
	async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
		const response = await this.#send({ type: "set_model", provider, modelId });
		return this.#getData(response);
	}

	/**
	 * Cycle to next model.
	 */
	async cycleModel(): Promise<{
		model: { provider: string; id: string };
		thinkingLevel: ThinkingLevel | undefined;
		isScoped: boolean;
	} | null> {
		const response = await this.#send({ type: "cycle_model" });
		return this.#getData(response);
	}

	/**
	 * Get list of available models.
	 */
	async getAvailableModels(): Promise<ModelInfo[]> {
		const response = await this.#send({ type: "get_available_models" });
		return this.#getData<{ models: ModelInfo[] }>(response).models;
	}

	/**
	 * Get list of available slash commands.
	 */
	async getAvailableCommands(): Promise<RpcAvailableSlashCommand[]> {
		const response = await this.#send({ type: "get_available_commands" });
		return this.#getData<{ commands: RpcAvailableSlashCommand[] }>(response).commands;
	}

	/**
	 * Pi-compatible append-history read. Delegates to the canonical
	 * `SessionManager` on the server: no `since` returns all entries in append
	 * order, `since` returns entries strictly after the matching durable entry.
	 *
	 * The session's `entry_patch` records are not listed: an entry whose parent
	 * is a record, and a `leafId` that names one, take the record's parent, also
	 * for a record an earlier `since` read returned. The client does not apply
	 * the records, and must not: the server serves its live entries
	 * (`selectRpcEntries` in `modes/rpc/rpc-compat.ts` slices
	 * `SessionManager.getEntries`), which already carry each record's fields.
	 * `SessionManager.patchEntries` sets them before it appends the record, and
	 * a load applies the records it reads (`SessionManager`'s load calls
	 * `applyEntryPatches`). A record the server holds keeps its fields after a
	 * later rewrite-only pass replaced them in the entry, for example images a
	 * later pass dropped from an elided result: only the line a full rewrite
	 * writes loses them (`withoutEntryPatches` in `session/entry-patches.ts`).
	 * Applying such a record again would bring the replaced values back.
	 */
	async getEntries(since?: string): Promise<{ entries: SessionEntry[]; leafId: string | null }> {
		const response = await this.#send({ type: "get_entries", since });
		const read = this.#getData<{ entries: SessionEntry[]; leafId: string | null }>(response);
		if (since === undefined) this.#entryRecordParents.clear();
		const entries = entriesPastRecords(read.entries, this.#entryRecordParents);
		return { entries, leafId: pastRecords(read.leafId, this.#entryRecordParents) };
	}

	/**
	 * Pi-compatible session tree plus the current leaf id.
	 *
	 * The session's `entry_patch` records are not listed: the children of a
	 * record node take its place among its parent's children, with the
	 * record's parent as their entries' parent, and a `leafId` that names a
	 * record names that parent. The client does not apply the records, and
	 * must not, for the reason {@link getEntries} gives: the tree's entries are
	 * the server's live entries (`SessionManager.getTree`), which already carry
	 * each record's fields.
	 */
	async getTree(): Promise<{ tree: SessionTreeNode[]; leafId: string | null }> {
		const response = await this.#send({ type: "get_tree" });
		const read = this.#getData<{ tree: SessionTreeNode[]; leafId: string | null }>(response);
		return treePastRecords(read.tree, read.leafId);
	}

	async listWithheldEntries(): Promise<WithheldEntryInfo[]> {
		const response = await this.#send({ type: "list_withheld_entries" });
		return this.#getData<{ entries: WithheldEntryInfo[] }>(response).entries;
	}

	async previewWithheldLeft(conflictId: string): Promise<RpcPreviewWithheldOutcome> {
		const response = await this.#send({ type: "preview_withheld_left", conflictId });
		return this.#getData(response);
	}

	async resolveWithheldEntry(
		conflictId: string,
		choice: RpcResolveWithheldChoice,
	): Promise<RpcResolveWithheldOutcome> {
		const response = await this.#send({ type: "resolve_withheld_entry", conflictId, choice });
		return this.#getData(response);
	}

	/**
	 * Selectable thinking levels for the live model, with `off` first.
	 * OMP-only `auto`/`inherit` selectors are omitted from discovery.
	 */
	async getAvailableThinkingLevels(): Promise<ThinkingLevel[]> {
		const response = await this.#send({ type: "get_available_thinking_levels" });
		return this.#getData<{ levels: ThinkingLevel[] }>(response).levels;
	}

	/**
	 * Set thinking level.
	 */
	async setThinkingLevel(level: ThinkingLevel): Promise<void> {
		await this.#send({ type: "set_thinking_level", level });
	}

	/**
	 * Cycle thinking level.
	 */
	async cycleThinkingLevel(): Promise<{ level: ThinkingLevel } | null> {
		const response = await this.#send({ type: "cycle_thinking_level" });
		return this.#getData(response);
	}

	/**
	 * Set steering mode.
	 */
	async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
		await this.#send({ type: "set_steering_mode", mode });
	}

	/**
	 * Set follow-up mode.
	 */
	async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
		await this.#send({ type: "set_follow_up_mode", mode });
	}

	/**
	 * Compact session context.
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		const response = await this.#send({ type: "compact", customInstructions });
		return this.#getData(response);
	}

	/**
	 * Set auto-compaction enabled/disabled.
	 */
	async setAutoCompaction(enabled: boolean): Promise<void> {
		await this.#send({ type: "set_auto_compaction", enabled });
	}

	/** Set the session-scoped cache warming mode and return the effective mode. */
	async setCacheWarming(mode: CacheWarmingMode): Promise<CacheWarmingMode> {
		const response = await this.#send({ type: "set_cache_warming", mode });
		return this.#getData<{ mode: CacheWarmingMode }>(response).mode;
	}

	/**
	 * Set auto-retry enabled/disabled.
	 */
	async setAutoRetry(enabled: boolean): Promise<void> {
		await this.#send({ type: "set_auto_retry", enabled });
	}

	/**
	 * Abort in-progress retry.
	 */
	async abortRetry(): Promise<void> {
		await this.#send({ type: "abort_retry" });
	}

	/**
	 * Execute a bash command, optionally keeping its output out of model context.
	 * Excluded commands require an explicitly advertised runtime capability.
	 */
	async bash(command: string, options?: { excludeFromContext?: boolean }): Promise<BashResult> {
		if (options?.excludeFromContext === true && !this.#supportsBashExcludeFromContext) {
			throw new Error("RPC runtime does not support bash context exclusion");
		}
		const response = await this.#send({ type: "bash", command, excludeFromContext: options?.excludeFromContext });
		return this.#getData(response);
	}

	/**
	 * Abort the running bash command. Resolves once its run has ended; throws (code
	 * `stop_unconfirmed`) when it had not ended within the agent's bound.
	 */
	async abortBash(): Promise<void> {
		this.#getData(await this.#send({ type: "abort_bash" }));
	}

	/**
	 * Get session statistics.
	 */
	async getSessionStats(): Promise<SessionStats> {
		const response = await this.#send({ type: "get_session_stats" });
		return this.#getData(response);
	}

	/**
	 * Which of `sessionIds` a running process (this one included) owns, probed
	 * without taking ownership. Ids in neither list are free.
	 */
	async getSessionLease(sessionIds: string[]): Promise<SessionLeaseReport> {
		const response = await this.#send({ type: "get_session_lease", sessionIds });
		return this.#getData(response);
	}

	/**
	 * Ask a side question (`/btw`), or a follow-up in topic `recordId`. Resolves with the
	 * running record; the answer streams via {@link onBtwDelta} and {@link onBtwRecord}.
	 */
	async btw(question: string, recordId?: string): Promise<RpcBtwHistoryRecord> {
		const response = await this.#send({ type: "btw", question, ...(recordId === undefined ? {} : { recordId }) });
		return this.#getData<{ record: RpcBtwHistoryRecord }>(response).record;
	}

	/** Cancel the running side question (only if it is `recordId`, when given). */
	async cancelBtw(recordId?: string): Promise<boolean> {
		const response = await this.#send({ type: "btw_cancel", ...(recordId === undefined ? {} : { recordId }) });
		return this.#getData<{ cancelled: boolean }>(response).cancelled;
	}

	/** This session's side questions, newest first. */
	async getBtwHistory(): Promise<readonly RpcBtwHistoryRecord[]> {
		const response = await this.#send({ type: "get_btw_history" });
		return this.#getData<{ records: readonly RpcBtwHistoryRecord[] }>(response).records;
	}

	/**
	 * Summarize the session into a handoff document and compact it in place. The handoff commits when the compaction
	 * is appended; a step after that which failed is reported in `failuresAfterCommit`.
	 */
	async handoff(customInstructions?: string): Promise<RpcHandoffResult | null> {
		const response = await this.#send({ type: "handoff", customInstructions });
		return this.#getData(response);
	}

	/**
	 * Export session to HTML.
	 */
	async exportHtml(outputPath?: string): Promise<{ path: string }> {
		const response = await this.#send({ type: "export_html", outputPath });
		return this.#getData(response);
	}

	/**
	 * Switch to a different session file, optionally with `model` instead of its saved one.
	 * @returns Object with `cancelled: true` if an extension cancelled the switch, and the steps that failed after it
	 *   committed in `failuresAfterCommit`
	 */
	async switchSession(
		sessionPath: string,
		model?: { provider: string; modelId: string },
	): Promise<RpcSessionChangeData> {
		const response = await this.#send({ type: "switch_session", sessionPath, ...model });
		return this.#getData(response);
	}

	/**
	 * Replace the session's todo list; it is recorded on the current branch.
	 * @returns The normalized phases now in effect
	 */
	async setTodos(phases: TodoPhase[]): Promise<TodoPhase[]> {
		const response = await this.#send({ type: "set_todos", phases });
		return this.#getData<{ todoPhases: TodoPhase[] }>(response).todoPhases;
	}

	/**
	 * Branch from a specific message.
	 * @returns Object with `text` (the message text), `cancelled` (if extension cancelled), and the steps that failed
	 *   after the branch committed in `failuresAfterCommit`
	 */
	async branch(entryId: string): Promise<RpcBranchResult> {
		const response = await this.#send({ type: "branch", entryId });
		return this.#getData(response);
	}

	/**
	 * Fork into a new session file and switch to it: history up to and including
	 * `entryId`, or the whole session when omitted.
	 * @returns Object with `cancelled: true` if an extension cancelled the fork, and the steps that failed after it
	 *   committed in `failuresAfterCommit`
	 */
	async fork(entryId?: string): Promise<RpcSessionChangeData> {
		const response = await this.#send({ type: "fork", entryId });
		return this.#getData(response);
	}

	/**
	 * Move the leaf to `entryId` in the same session file, optionally summarizing the branch it leaves. The steps that
	 * failed after the leaf moved are in `failuresAfterCommit`.
	 */
	async navigateTree(
		entryId: string,
		options: { summarize?: boolean; customInstructions?: string } = {},
	): Promise<RpcNavigateTreeResult> {
		// A branch summary is a model call; it ends early only through `abortBranchSummary`.
		return this.#getData(await this.#send({ type: "navigate_tree", entryId, ...options }, 600_000));
	}

	/** Stop a running `navigateTree` summary; that navigation resolves `{ cancelled: true, aborted: true }`. */
	async abortBranchSummary(): Promise<void> {
		this.#getData(await this.#send({ type: "abort_branch_summary" }));
	}

	/** Set an entry's label, or clear it with `undefined`. */
	async setLabel(entryId: string, label: string | undefined): Promise<void> {
		this.#getData(await this.#send({ type: "set_label", entryId, label }));
	}

	/**
	 * Get messages available for branching.
	 */
	async getBranchMessages(): Promise<Array<{ entryId: string; text: string }>> {
		const response = await this.#send({ type: "get_branch_messages" });
		return this.#getData<{ messages: Array<{ entryId: string; text: string }> }>(response).messages;
	}

	/**
	 * Get text of last assistant message.
	 */
	async getLastAssistantText(): Promise<string | null> {
		const response = await this.#send({ type: "get_last_assistant_text" });
		return this.#getData<{ text: string | null }>(response).text;
	}

	/**
	 * Ghost-text suffix for the prose word ending at `cursor` (a UTF-16 offset
	 * into `text`), from the `spelling.autocomplete` engine; `null` when none applies.
	 */
	async predictWord(text: string, cursor: number): Promise<string | null> {
		// The server runs one prediction at a time per session and holds at most one
		// more behind it, so this request may wait out an in-flight cold request
		// (up to 3 daemon-start rounds of 30s plus a 30s first completion) before
		// its own 30s completion: ~150s. Outlast that so the server's answer, not
		// our timeout, decides.
		const response = await this.#send({ type: "predict_word", text, cursor }, 155_000);
		return this.#getData<{ suffix: string | null }>(response).suffix;
	}

	/** Report a shown suggestion the user accepted or typed past, with the text and cursor it was shown at. */
	async predictWordFeedback(text: string, cursor: number, suggestion: string, accepted: boolean): Promise<void> {
		const response = await this.#send({ type: "predict_word_feedback", text, cursor, suggestion, accepted });
		this.#getData(response);
	}

	/**
	 * Get one stable, byte-bounded message page.
	 */
	async getMessagesPage(options: RpcMessagesPageOptions = {}): Promise<RpcMessagesPage> {
		const response = await this.#send({ type: "get_messages_page", ...options });
		return this.#getData<RpcMessagesPage>(response);
	}

	/** Get all messages, draining stable pages when protocol v2 is available. */
	async getMessages(): Promise<AgentMessage[]> {
		if (this.#protocolVersion === 2) {
			try {
				const messages: AgentMessage[] = [];
				const seenCursors = new Set<string>();
				let totalMessages: number | undefined;
				let cursor: string | undefined;
				do {
					const page = await this.getMessagesPage({ cursor, limit: 256 });
					if (
						!Number.isSafeInteger(page.totalMessages) ||
						page.totalMessages < 0 ||
						(totalMessages !== undefined && page.totalMessages !== totalMessages)
					)
						throw new Error("RPC message pagination returned an inconsistent total");
					totalMessages = page.totalMessages;
					messages.push(...page.messages);
					cursor = page.nextCursor;
					if (cursor && seenCursors.has(cursor)) throw new Error("RPC message pagination repeated a cursor");
					if (cursor) seenCursors.add(cursor);
				} while (cursor);
				if (messages.length !== totalMessages)
					throw new Error("RPC message pagination ended before the advertised total");
				return messages;
			} catch (error) {
				if (!isPageFallbackError(error)) throw error;
			}
		}
		const response = await this.#send({ type: "get_messages" });
		return this.#getData<{ messages: AgentMessage[] }>(response).messages;
	}

	/**
	 * Get list of OAuth providers available for login, with their current authentication status.
	 */
	async getLoginProviders(): Promise<Array<{ id: string; name: string; available: boolean; authenticated: boolean }>> {
		const response = await this.#send({ type: "get_login_providers" });
		return this.#getData<{
			providers: Array<{ id: string; name: string; available: boolean; authenticated: boolean }>;
		}>(response).providers;
	}

	/**
	 * Trigger OAuth login for the given provider.
	 * The server will emit an `open_url` extension_ui_request for the auth URL.
	 * Providers that require pasted-code completion may then emit an `input`
	 * extension_ui_request; pass `onManualCodeInput` to satisfy it.
	 * Resolves when login completes or rejects on failure.
	 *
	 * @param onOpenUrl Called when the server emits the auth URL. The host must
	 *   open `url` in a browser. When the flow's callback server hosts a
	 *   `/launch` redirect, `launchUrl` is a short loopback URL that 302s to
	 *   `url` — hosts SHOULD surface it as the truncation-safe copy target so
	 *   terminal viewport clipping cannot corrupt trailing OAuth query
	 *   parameters (e.g. `code_challenge_method=S256`).
	 */
	async login(
		providerId: string,
		options?: {
			onOpenUrl?: (url: string, instructions?: string, launchUrl?: string) => void;
			onManualCodeInput?: (prompt: { title: string; placeholder?: string }) => string | Promise<string>;
		},
	): Promise<{ providerId: string }> {
		const { onManualCodeInput, onOpenUrl } = options ?? {};
		const listener =
			onOpenUrl || onManualCodeInput
				? (req: RpcExtensionUIRequest) => {
						if (req.method === "open_url") {
							onOpenUrl?.(req.url, req.instructions, req.launchUrl);
							return;
						}
						// Provider login rejects secret prompts on the server, so any `secret: true`
						// input frame is an unrelated concurrent extension dialog and must not be
						// intercepted as unmasked OAuth code input.
						if (req.method !== "input" || req.secret || !onManualCodeInput) return;
						// The prompt can outlive the agent (e.g. a broken stdin pipe stops the client); drop the reply
						// instead of throwing "Client not started" out of a detached promise chain.
						void Promise.resolve(onManualCodeInput({ title: req.title, placeholder: req.placeholder })).then(
							value => {
								if (this.#process) this.#writeFrame({ type: "extension_ui_response", id: req.id, value });
							},
							() => {
								if (this.#process) {
									this.#writeFrame({ type: "extension_ui_response", id: req.id, cancelled: true });
								}
							},
						);
					}
				: undefined;
		if (listener) this.#extensionUiListeners.add(listener);
		try {
			const response = await this.#send({ type: "login", providerId }, 600_000);
			return this.#getData<{ providerId: string }>(response);
		} finally {
			if (listener) this.#extensionUiListeners.delete(listener);
		}
	}

	/** List the stored credentials `logout()` can remove for a provider, active first. */
	async getLogoutAccounts(providerId: string): Promise<LogoutAccount[]> {
		const response = await this.#send({ type: "get_logout_accounts", providerId });
		return this.#getData<{ accounts: LogoutAccount[] }>(response).accounts;
	}

	/**
	 * Remove one stored credential. Rejects when it is no longer stored.
	 * `remainingSource` names what still authenticates the provider (another stored credential, env var, config).
	 */
	async logout(providerId: string, credentialId: number): Promise<{ remainingSource?: string }> {
		const response = await this.#send({ type: "logout", providerId, credentialId });
		return this.#getData<{ remainingSource?: string }>(response);
	}

	/**
	 * Replace the host-owned custom tools exposed to the RPC session.
	 * Changes take effect before the next model call.
	 */
	async setCustomTools(tools: RpcClientCustomTool[]): Promise<string[]> {
		this.#customTools = [...tools];
		if (!this.#process) {
			return this.#customTools.map(tool => tool.name);
		}
		const definitions: RpcHostToolDefinition[] = this.#customTools.map(tool => ({
			name: tool.name,
			label: tool.label,
			description: tool.description,
			parameters: tool.parameters,
			hidden: tool.hidden,
			loadMode: tool.loadMode,
			readsSkillUris: tool.readsSkillUris,
		}));
		const response = await this.#send({ type: "set_host_tools", tools: definitions });
		return this.#getData<{ toolNames: string[] }>(response).toolNames;
	}

	// =========================================================================
	// Helpers
	// =========================================================================

	/**
	 * Wait for agent to become idle (no streaming).
	 * Resolves when agent_end event is received.
	 */
	waitForIdle(timeout = 60000): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let settled = false;
		const unsubscribe = this.onEvent(event => {
			if (event.type === "agent_end") {
				settled = true;
				unsubscribe();
				clearTimeout(timeoutId);
				resolve();
			}
		});

		const timeoutId = this.#startTimeout(timeout, () => {
			if (settled) return;
			settled = true;
			unsubscribe();
			reject(new Error(`Timeout waiting for agent to become idle. Stderr: ${this.#process?.peekStderr() ?? ""}`));
		});
		return promise;
	}

	/**
	 * Collect events until agent becomes idle.
	 */
	collectEvents(timeout = 60000): Promise<AgentEvent[]> {
		const { promise, resolve, reject } = Promise.withResolvers<AgentEvent[]>();
		const events: AgentEvent[] = [];
		let settled = false;
		const unsubscribe = this.onEvent(event => {
			events.push(event);
			if (event.type === "agent_end") {
				settled = true;
				unsubscribe();
				clearTimeout(timeoutId);
				resolve(events);
			}
		});

		const timeoutId = this.#startTimeout(timeout, () => {
			if (settled) return;
			settled = true;
			unsubscribe();
			reject(new Error(`Timeout collecting events. Stderr: ${this.#process?.peekStderr() ?? ""}`));
		});
		return promise;
	}

	/**
	 * Wait until the session is done, not merely yielded: resolves at once when
	 * `get_state` reports it settled, otherwise at the next `session_settled`.
	 * Use after {@link promptAndWait} when background jobs may still wake the agent.
	 */
	async waitForSettled(timeout = 60000): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const unsubscribe = this.onSessionSettled(resolve);
		let timeoutId: NodeJS.Timeout | undefined;
		try {
			// Subscribed before asking, so a settle between the two cannot be missed.
			if ((await this.getState()).isSettled) return;
			timeoutId = this.#startTimeout(timeout, () => {
				reject(new Error(`Timeout waiting for session_settled. Stderr: ${this.#process?.peekStderr() ?? ""}`));
			});
			await promise;
		} finally {
			unsubscribe();
			clearTimeout(timeoutId);
		}
	}

	/**
	 * Send a prompt and wait for its own `prompt_result`, returning the agent events
	 * streamed meanwhile. A local-only prompt answered synchronously resolves with
	 * the events seen so far.
	 */
	async promptAndWait(message: string, images?: ImageContent[], timeout = 60000): Promise<AgentEvent[]> {
		const id = `req_${++this.#requestId}`;
		const events: AgentEvent[] = [];
		const { promise, resolve, reject } = Promise.withResolvers<AgentEvent[]>();
		const unsubscribe = this.onEvent(event => events.push(event));
		this.#promptResultWaiters.set(id, result => {
			if (result.status === "error") {
				reject(new Error(result.error?.message ?? "Prompt failed"));
				return;
			}
			resolve(events);
		});
		this.#promptErrorWaiters.set(id, reject);
		let timeoutId: NodeJS.Timeout | undefined;
		try {
			const response = await this.#send({ type: "prompt", message, images }, 30_000, id);
			const data = this.#getData<{ agentInvoked?: boolean } | undefined>(response);
			if (data?.agentInvoked === false) return events;
			timeoutId = this.#startTimeout(timeout, () => {
				reject(new Error(`Timeout waiting for prompt_result. Stderr: ${this.#process?.peekStderr() ?? ""}`));
			});
			return await promise;
		} finally {
			unsubscribe();
			clearTimeout(timeoutId);
			this.#promptResultWaiters.delete(id);
			this.#promptErrorWaiters.delete(id);
		}
	}

	// =========================================================================
	// Internal
	// =========================================================================

	#handleLine(data: unknown): void {
		// Check if it's a response to a pending request
		if (isRpcResponse(data)) {
			const id = data.id;
			if (id && this.#pendingRequests.has(id)) {
				const pending = this.#pendingRequests.get(id)!;
				this.#pendingRequests.delete(id);
				pending.resolve(data);
				return;
			}
			if (id && data.success === false) {
				const rejectLate = this.#promptErrorWaiters.get(id);
				if (rejectLate) {
					this.#promptErrorWaiters.delete(id);
					rejectLate(new RpcCommandError(data.error, data.command, data.code));
					return;
				}
			}
		}

		if (isRpcHostToolCallRequest(data)) {
			void this.#handleHostToolCall(data);
			return;
		}

		if (isRpcExtensionUiRequest(data)) {
			for (const listener of this.#extensionUiListeners) {
				listener(data);
			}
			return;
		}

		if (isRpcHostToolCancelRequest(data)) {
			this.#pendingHostToolCalls.get(data.targetId)?.controller.abort();
			return;
		}

		if (isRpcSubagentLifecycleFrame(data)) {
			for (const listener of this.#subagentLifecycleListeners) {
				listener(data.payload);
			}
			return;
		}

		if (isRpcSubagentProgressFrame(data)) {
			for (const listener of this.#subagentProgressListeners) {
				listener(data.payload);
			}
			return;
		}

		if (isRpcSubagentEventFrame(data)) {
			for (const listener of this.#subagentEventListeners) {
				listener(data.payload);
			}
			return;
		}

		if (isRpcLiveFrame(data)) {
			for (const listener of this.#liveListeners) {
				listener(data);
			}
			return;
		}

		if (isRpcDictationFrame(data)) {
			for (const listener of this.#dictationListeners) {
				listener(data);
			}
			return;
		}

		if (isRpcSessionSettledFrame(data)) {
			for (const listener of this.#sessionSettledListeners) {
				listener();
			}
			return;
		}

		if (isRpcPromptResultFrame(data)) {
			if (data.id !== undefined) this.#promptResultWaiters.get(data.id)?.(data);
			for (const listener of this.#promptResultListeners) {
				listener(data);
			}
			return;
		}

		if (isRpcAvailableCommandsUpdateFrame(data)) {
			for (const listener of this.#availableCommandsUpdateListeners) {
				listener(data.commands);
			}
			return;
		}

		if (isRpcBtwDeltaFrame(data)) {
			for (const listener of this.#btwDeltaListeners) listener(data);
			return;
		}

		if (isRpcBtwRecordFrame(data)) {
			for (const listener of this.#btwRecordListeners) listener(data.record);
			return;
		}

		if (!isAgentSessionEvent(data)) return;

		for (const listener of this.#sessionEventListeners) {
			listener(data);
		}

		if (!isAgentEvent(data)) return;

		for (const listener of this.#eventListeners) {
			listener(data);
		}
	}

	/**
	 * Send `command` and resolve with its response. `timeoutMs` bounds the wait;
	 * `null` sets no bound, and the request still rejects once the process exits
	 * or the client stops.
	 */
	#send(
		command: RpcCommandBody,
		timeoutMs: number | null = 30_000,
		id = `req_${++this.#requestId}`,
	): Promise<RpcResponse> {
		if (!this.#process?.stdin) {
			throw new Error("Client not started");
		}
		const fullCommand = { ...command, id } as RpcCommand;
		const { promise, resolve, reject } = Promise.withResolvers<RpcResponse>();
		let settled = false;
		const timeoutId =
			timeoutMs === null
				? undefined
				: this.#startTimeout(timeoutMs, () => {
						if (settled) return;
						this.#pendingRequests.delete(id);
						settled = true;
						reject(
							new Error(
								`Timeout waiting for response to ${command.type}. Stderr: ${this.#process?.peekStderr() ?? ""}`,
							),
						);
					});

		this.#pendingRequests.set(id, {
			resolve: response => {
				if (settled) return;
				settled = true;
				clearTimeout(timeoutId);
				resolve(response);
			},
			reject: error => {
				if (settled) return;
				settled = true;
				clearTimeout(timeoutId);
				reject(error);
			},
		});

		const fail = (err: Error) => {
			this.#pendingRequests.delete(id);
			if (settled) return;
			settled = true;
			clearTimeout(timeoutId);
			reject(err);
		};
		// Settle this promise on a synchronous throw too (e.g. a non-serializable command): the caller only
		// receives `promise`, so a later rejection routed through `fail` would otherwise be unhandled.
		try {
			this.#writeFrame(fullCommand, fail);
		} catch (err) {
			fail(toError(err));
		}
		return promise;
	}

	async #handleHostToolCall(request: RpcHostToolCallRequest): Promise<void> {
		const tool = this.#customTools.find(candidate => candidate.name === request.toolName);
		if (!tool) {
			this.#writeFrame({
				type: "host_tool_result",
				id: request.id,
				result: {
					content: [{ type: "text", text: `Host tool "${request.toolName}" is not registered` }],
					details: {},
				},
				isError: true,
			} satisfies RpcHostToolResult);
			return;
		}

		const controller = new AbortController();
		this.#pendingHostToolCalls.set(request.id, { controller });

		const sendUpdate = (partialResult: RpcClientToolResult<unknown>): void => {
			if (controller.signal.aborted) return;
			this.#writeFrame({
				type: "host_tool_update",
				id: request.id,
				partialResult: normalizeToolResult(partialResult),
			} satisfies RpcHostToolUpdate);
		};

		try {
			const result = await tool.execute(request.arguments, {
				toolCallId: request.toolCallId,
				signal: controller.signal,
				sendUpdate,
			});
			if (controller.signal.aborted) return;
			this.#writeFrame({
				type: "host_tool_result",
				id: request.id,
				result: normalizeToolResult(result),
			} satisfies RpcHostToolResult);
		} catch (error) {
			if (controller.signal.aborted) return;
			this.#writeFrame({
				type: "host_tool_result",
				id: request.id,
				result: {
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: {},
				},
				isError: true,
			} satisfies RpcHostToolResult);
		} finally {
			this.#pendingHostToolCalls.delete(request.id);
		}
	}

	#writeFrame(
		frame: RpcCommand | RpcExtensionUIResponse | RpcHostToolResult | RpcHostToolUpdate,
		onError?: (error: Error) => void,
	): void {
		if (!this.#process?.stdin) {
			throw new Error("Client not started");
		}
		const child = this.#process;
		const stdin = child.stdin;
		// Serialize first: a non-serializable frame is the caller's error, not a pipe failure.
		const line = `${JSON.stringify(frame)}\n`;
		// A broken stdin pipe is terminal: fail this frame's request, then stop so start() can relaunch.
		const failed = (err: unknown) => {
			onError?.(toError(err));
			if (this.#process === child) void this.stop();
		};
		try {
			const write = stdin.write(line);
			if (isPromise(write)) write.catch(failed);
			if (!("flush" in stdin)) return;
			const flushResult = (stdin as FileSink).flush();
			if (isPromise(flushResult)) flushResult.catch(failed);
		} catch (err) {
			failed(err);
		}
	}

	#getData<T>(response: RpcResponse): T {
		if (!response.success) {
			const errorResponse = response as Extract<RpcResponse, { success: false }>;
			throw new RpcCommandError(errorResponse.error, errorResponse.command, errorResponse.code);
		}
		// Type assertion: we trust response.data matches T based on the command sent.
		// This is safe because each public method specifies the correct T for its command.
		const successResponse = response as Extract<RpcResponse, { success: true; data: unknown }>;
		return successResponse.data as T;
	}
}
