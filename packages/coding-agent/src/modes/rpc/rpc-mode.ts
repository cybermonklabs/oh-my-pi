/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur (message frames stamped with `messageId`)
 * - Prompt completion: one `prompt_result` per accepted prompt, correlated by the command `id`
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type QueuedDeliveryHold, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { $env, isRecord, logger, postmortem, Snowflake, toError } from "@oh-my-pi/pi-utils";
import { formatModelStringWithRouting } from "../../config/model-resolver";
import { ABORT_STOP_WAIT_MS } from "../../exec/bash-executor";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import {
	type ExtensionAskDialogQuestion,
	type ExtensionAskDialogResult,
	type ExtensionAskDialogSubmitResult,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	type ExtensionUISelectItem,
	type ExtensionWidgetOptions,
	getExtensionUISelectOptionLabel,
	timedOutAskDialogResult,
} from "../../extensibility/extensions";
import { loadSkillPrompt } from "../../extensibility/skills";
import { type RpcSkillCommandSession, resolveRpcSkillInvocation, runRpcSkillCommand } from "./rpc-skill-invocation";
import { type Theme, theme } from "@oh-my-pi/pi-tui/theme";
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import { AgentRegistry } from "../../registry/agent-registry";
import {
	type WordCompletionEngine,
	type WordCompletionMethod,
	type WordCompletionQuery,
	wordCompletionQuery,
} from "@oh-my-pi/pi-tui/prompt/word-completion";
import { requestTextPrediction, textPredictionBackend } from "../../predict/client";
import {
	type AgentSession,
	type NavigateTreeResult,
	SessionBusyError,
	SHUTDOWN_CONSOLIDATE_BUDGET_MS,
} from "../../session/agent-session";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import type { MCPManager } from "../../mcp/manager";
import { reconnectMcpManagerServer } from "../../mcp/oauth-reauth";
import type {
	IdleSteerOptions,
	ManualPass,
	ManualPassKind,
	RestoredQueuedMessage,
} from "../../session/agent-session-types";
import { CACHE_WARMING_MODES } from "../../session/cache-warmer";
import { describeThrown, FailuresAfterCommit, failureAfterCommitMessage } from "../../session/failures-after-commit";
import { findMostRecentSessionWithContinuation } from "../../session/session-listing";
import { probeSessionLeases } from "../../session/session-storage";
import type { LeftPreview, ResolveWithheldChoice } from "../../session/session-manager";
import {
	assertSessionsOnDisk,
	NO_SESSION_LEASE_REASON,
	SessionStorageUnsupportedError,
} from "../../session/session-storage-config";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { attachStorageUserWarnings, writeStorageWarningToStderr } from "../../session/storage-user-warnings";
import { executeAcpBuiltinSlashCommand } from "../../slash-commands/acp-builtins";
import { buildAvailableSlashCommands } from "../../slash-commands/available-commands";
import { listLogoutAccounts, logoutCredential } from "../../slash-commands/helpers/logout";
import { cfgSttEnabled } from "../../stt/settings";
import type { SlashCommandHost } from "../../slash-commands/types";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import type { EventBus } from "../../utils/event-bus";
import { selectRpcEntries } from "./rpc-compat";
import { calculateTokensPerSecond } from "../../utils/token-rate";
import { disposalFailureReport, formatPersistenceFailure, formatPersistenceNotice } from "../persistence-failure";
import { initializeExtensions } from "../runtime-init";
import { cfgSpellingAutocomplete } from "../settings";
import { isRpcHostToolResult, isRpcHostToolUpdate, RpcHostToolBridge } from "./host-tools";
import { isRpcHostUriResult, RpcHostUriBridge } from "./host-uris";
import { rpcBusyCode } from "./rpc-busy-code";
import { MAX_RPC_FRAME_BYTES, MAX_RPC_REASSEMBLED_BYTES, RpcFrameEncoder } from "./rpc-frame";
import { claimRpcInput, readRpcInputFrames } from "./rpc-input";
import { pageRpcMessages, RPC_MESSAGES_PAGE_BUSY_ERROR, RpcMessagesPageError } from "./rpc-messages";
import { RpcBtwController } from "./rpc-btw";
import { RpcGoalController } from "./rpc-goal";
import { RpcDictationBridge, type RpcDictationControllerFactory } from "./rpc-dictation";
import { RpcLiveBridge, type RpcLiveSessionFactory } from "./rpc-live";
import { RpcOutputWriter } from "./rpc-output";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	type RpcPromptTicket,
	watchAndReportPromptResult,
} from "./rpc-prompt-results";
import { RpcSessionEventForwarder } from "./rpc-session-events";
import { RpcSessionSettleWatcher, watchedScheduledTurnProbe } from "./rpc-session-settle";
import {
	type RpcOwnedSubagent,
	RpcSubagentRegistry,
	readRpcSubagentTranscript,
	resolveOwnedLiveSubagent,
} from "./rpc-subagents";
import type {
	RpcAbortAndRestoreQueueResult,
	RpcBranchResult,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcExtensionUISelectOptionDetail,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolDefinition,
	RpcHostToolResult,
	RpcHostToolUpdate,
	RpcHostUriCancelRequest,
	RpcHostUriRequest,
	RpcHostUriResult,
	RpcOpenSessionResult,
	RpcRemoveQueuedMessageResult,
	RpcResponse,
	RpcSessionChangeData,
	RpcSessionState,
	RpcSubagentSubscriptionLevel,
	RpcTransitionFailures,
	RpcWithheldLeftPreview,
} from "./rpc-types";

const INVALID_TEXT_CURSOR_ERROR = "cursor must be an integer UTF-16 offset within text";

function isTextCursor(text: unknown, cursor: unknown): text is string {
	return (
		typeof text === "string" &&
		typeof cursor === "number" &&
		Number.isInteger(cursor) &&
		cursor >= 0 &&
		cursor <= text.length
	);
}

/**
 * Composer ghost-text query at a UTF-16 cursor offset, gated like the TUI
 * editor's: only at the end of a line, and only for a prose word.
 */
function wordQueryAt(text: string, cursor: number): WordCompletionQuery | undefined {
	if (cursor < text.length && text[cursor] !== "\n") return undefined;
	const lines = text.split("\n");
	let cursorLine = 0;
	let lineStart = 0;
	while (lineStart + lines[cursorLine]!.length < cursor) lineStart += lines[cursorLine++]!.length + 1;
	return wordCompletionQuery(lines, cursorLine, cursor - lineStart);
}

interface QueuedWordPrediction {
	engine: WordCompletionEngine;
	query: WordCompletionQuery;
	resolve(suffix: string | null): void;
	reject(error: unknown): void;
}

/**
 * `predict_word` answers for one RPC session, with the TUI provider's flow
 * control: one engine request in flight, and a newer request replaces the one
 * waiting behind it (the replaced request answers `null`), so a burst of
 * typing costs the shared daemon at most two inferences.
 */
export class RpcWordPredictor {
	#busy = false;
	#queued: QueuedWordPrediction | undefined;
	readonly #request: typeof requestTextPrediction;

	/** `request` is a test seam. */
	constructor(request: typeof requestTextPrediction = requestTextPrediction) {
		this.#request = request;
	}

	/**
	 * Ghost-text suffix for the word ending at `cursor`, or `null` when the
	 * engine is off, nothing applies, or a newer request superseded this one.
	 * Rejects when the prediction daemon cannot answer.
	 */
	predict(method: WordCompletionMethod, text: string, cursor: number): Promise<string | null> {
		if (method === "off") return Promise.resolve(null);
		const query = wordQueryAt(text, cursor);
		if (!query) return Promise.resolve(null);
		if (!this.#busy) return this.#run(method, query);
		this.#queued?.resolve(null);
		const { promise, resolve, reject } = Promise.withResolvers<string | null>();
		this.#queued = { engine: method, query, resolve, reject };
		return promise;
	}

	async #run(engine: WordCompletionEngine, query: WordCompletionQuery): Promise<string | null> {
		this.#busy = true;
		try {
			const { suggestion } = await this.#request(engine, query.before, query.prefix);
			return suggestion?.suffix || null;
		} finally {
			this.#busy = false;
			const next = this.#queued;
			this.#queued = undefined;
			if (next) void this.#run(next.engine, next.query).then(next.resolve, next.reject);
		}
	}
}

// Re-export types for consumers
export type * from "./rpc-types";

export type PendingExtensionRequest = {
	resolve: (response: RpcExtensionUIResponse) => void;
	reject: (error: Error) => void;
};

/** Pending extension UI request map that can fail closed when the RPC client disconnects. */
export class RpcPendingExtensionRequests extends Map<string, PendingExtensionRequest> {
	#closedError: Error | undefined;

	override set(id: string, request: PendingExtensionRequest): this {
		if (this.#closedError) {
			request.reject(this.#closedError);
			return this;
		}
		return super.set(id, request);
	}

	/** Reject every active and future extension UI request. */
	rejectAll(message: string): void {
		if (!this.#closedError) this.#closedError = new Error(message);
		const requests = Array.from(this.values());
		this.clear();
		for (const request of requests) {
			request.reject(this.#closedError);
		}
	}
}

type RpcOutput = (
	obj:
		| RpcResponse
		| RpcExtensionUIRequest
		| RpcHostToolCallRequest
		| RpcHostToolCancelRequest
		| RpcHostUriRequest
		| RpcHostUriCancelRequest
		| object,
) => void;

export type RpcSessionChangeCommand = Extract<
	RpcCommand,
	{ type: "new_session" } | { type: "switch_session" } | { type: "branch" } | { type: "fork" }
>;

export type RpcQueueModeCommand = Extract<
	RpcCommand,
	{ type: "set_steering_mode" } | { type: "set_follow_up_mode" } | { type: "set_interrupt_mode" }
>;

export type RpcSessionChangeResult =
	| { type: "new_session"; data: RpcSessionChangeData }
	| { type: "switch_session"; data: RpcSessionChangeData }
	| { type: "branch"; data: RpcBranchResult }
	| { type: "fork"; data: RpcSessionChangeData };

/**
 * A transition command's result with the steps that failed after its commit. RPC passes each transition its own
 * {@link FailuresAfterCommit}, so the session emits no notice for them: the response is the one place an RPC client
 * sees them, whichever listener it uses. The field is left out when no step failed. `data` is any object: a literal
 * that shares no field with the all-optional {@link RpcTransitionFailures} is not assignable to it.
 */
function withFailuresAfterCommit<T extends object>(data: T, failures: FailuresAfterCommit): T & RpcTransitionFailures {
	return failures.messages.length > 0 ? { ...data, failuresAfterCommit: [...failures.messages] } : data;
}

/** How a failure after an RPC transition's commit names the transition: where it took the session, and its name. */
interface RpcTransitionReport {
	moved: () => string;
	transition: string;
}

function rpcTransitionReport(
	session: Pick<AgentSession, "sessionId">,
	command: "new_session" | "switch_session" | "branch" | "fork" | "navigate_tree" | "handoff",
): RpcTransitionReport {
	switch (command) {
		case "new_session":
			return { moved: () => `Started new session ${session.sessionId}`, transition: "new session" };
		case "switch_session":
			return { moved: () => `Switched to session ${session.sessionId}`, transition: "switch" };
		case "branch":
			return { moved: () => `Branched into session ${session.sessionId}`, transition: "branch" };
		case "fork":
			return { moved: () => `Forked into session ${session.sessionId}`, transition: "fork" };
		case "navigate_tree":
			return { moved: () => "Moved to another point of the session tree", transition: "navigation" };
		case "handoff":
			return { moved: () => "Handed off the session", transition: "handoff" };
	}
}

/** Records one of the RPC host's own steps that failed after a transition committed. Never throws. */
function recordRpcStepFailure(failures: FailuresAfterCommit, report: RpcTransitionReport, error: unknown): void {
	try {
		failures.add(failureAfterCommitMessage(report.moved(), report.transition, error));
	} catch (reportError) {
		logger.warn("Recording an RPC step that failed after a transition committed failed", {
			error: describeThrown(reportError),
		});
	}
}

/**
 * How the RPC host runs its own steps after a transition (the goal controller's end of the change, the command list
 * update). After one that committed (`committed` given), each runs on its own, and one that fails joins the
 * transition's failures in the response: the transition stays committed whatever the step does, so its failure is not
 * the command's error. After one that did not commit, a failure is the command's error.
 */
function rpcHostSteps(
	failures: FailuresAfterCommit,
	committed: RpcTransitionReport | undefined,
): (step: () => unknown) => Promise<void> {
	if (!committed) {
		return async step => {
			await step();
		};
	}
	return async step => {
		try {
			await step();
		} catch (error) {
			recordRpcStepFailure(failures, committed, error);
		}
	};
}

export type RpcSessionChangeSession = Pick<AgentSession, "newSession" | "switchSession" | "branch" | "fork">;

export type RpcSkillCommandResult = { agentInvoked: true };

/**
 * Skill branch of the `prompt` command: resolves the invocation cheaply, then
 * registers the slow dispatch with watchAndReportPromptResult and awaits
 * admission (or completion, for a message that settles without ever being
 * admitted) before answering. The caller still does not wait for the full
 * dispatch pipeline — building the skill prompt and running it (usage
 * preflight, compaction, provider calls) can outlast any client's prompt
 * timeout under provider stress; only queue admission gates the response.
 *
 * @returns `null` for a non-skill message, `"cancelled"` when `isCurrent`
 *   reports the submission was invalidated while the skill file was read.
 */
export async function dispatchRpcSkillPrompt(input: {
	ticket: RpcPromptTicket;
	session: RpcSkillCommandSession;
	message: string;
	streamingBehavior: "steer" | "followUp" | undefined;
	results: RpcPromptResults;
	onError: (error: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
	images?: ImageContent[];
	isCurrent?: () => boolean;
}): Promise<RpcSkillCommandResult | "cancelled" | null> {
	const invocation = resolveRpcSkillInvocation(input.session, input.message);
	if (!invocation) return null;
	// Read the skill before acknowledging the command so a missing SKILL.md
	// still fails immediately (a stale one is read from its rediscovered
	// replacement first). Rendering (and authorizing model tags) happens
	// only after the in-flight submission survives the currentness check.
	const loaded = await loadSkillPrompt(invocation.skill, input.session);
	if (input.isCurrent && !input.isCurrent()) return "cancelled";
	const built = input.session.renderUserSkillPrompt(loaded.skill, invocation, loaded.body);
	// A drop or failure before admission still resolves this wait: the watcher
	// reports it separately as a prompt_result.
	await watchAndReportPromptResult({
		ticket: input.ticket,
		startPrompt: onPromptAdmitted =>
			runRpcSkillCommand(input.session, invocation, {
				streamingBehavior: input.streamingBehavior,
				prebuilt: built,
				onPromptAdmitted,
				images: input.images,
				// An RPC client's command: input from outside the session.
				origin: "outside",
				throwOnDrop: true,
				onPromptQueued: queued => input.results.queued(input.ticket, queued),
			}),
		results: input.results,
		onError: input.onError,
		extensionUserMessageTracker: input.extensionUserMessageTracker,
	});
	return { agentInvoked: true };
}

export async function tryRunRpcSkillCommand(
	session: RpcSkillCommandSession,
	text: string,
	streamingBehavior: "steer" | "followUp" = "steer",
	images?: ImageContent[],
): Promise<RpcSkillCommandResult | false> {
	const invocation = resolveRpcSkillInvocation(session, text);
	if (!invocation) return false;
	// An RPC client's command: input from outside the session.
	await runRpcSkillCommand(session, invocation, { streamingBehavior, images, origin: "outside" });
	return { agentInvoked: true };
}

/**
 * Dependencies for {@link dispatchRpcInputFrame}. Provided by the RPC mode
 * entrypoint; broken out so tests can drive the input loop with stubs.
 */
export interface RpcInputFrameDeps {
	handleCommand: (command: RpcCommand) => Promise<RpcResponse>;
	output: RpcOutput;
	errorResponse: (id: string | undefined, command: string, message: string) => RpcResponse;
	trackBackgroundTask?: (task: Promise<void>) => void;
	pendingExtensionRequests: Map<string, PendingExtensionRequest>;
	onHostToolResult: (frame: RpcHostToolResult) => void;
	onHostToolUpdate: (frame: RpcHostToolUpdate) => void;
	onHostUriResult: (frame: RpcHostUriResult) => void;
}

/**
 * Structural guard for a well-formed extension UI response frame. Mirrors the
 * shape declared in {@link RpcExtensionUIResponse} — a truthy record with
 * `type === "extension_ui_response"` and a string `id`. Payload variants (value,
 * confirmed, cancelled) are validated at the read site.
 */
function isRpcExtensionUIResponse(value: unknown): value is RpcExtensionUIResponse {
	if (!isRecord(value)) return false;
	return value.type === "extension_ui_response" && typeof value.id === "string";
}

/** Dispatch side-channel frames that must overtake the serialized command queue. */
export function dispatchRpcControlFrame(parsed: unknown, deps: RpcInputFrameDeps): boolean {
	if (isRpcExtensionUIResponse(parsed)) {
		const pending = deps.pendingExtensionRequests.get(parsed.id);
		if (pending) pending.resolve(parsed);
		return true;
	}

	if (isRpcHostToolResult(parsed)) {
		deps.onHostToolResult(parsed);
		return true;
	}

	if (isRpcHostToolUpdate(parsed)) {
		deps.onHostToolUpdate(parsed);
		return true;
	}

	if (isRpcHostUriResult(parsed)) {
		deps.onHostUriResult(parsed);
		return true;
	}

	return false;
}

/**
 * The live-session types. All four wait for startup ({@link waitsForStartup}) and all four skip the
 * serial queue ({@link BACKGROUND_COMMANDS}), which is what keeps the ones read while startup ran in
 * read order. Both sets spread this one, so neither can lose a live type while the other keeps it.
 * A Set, not a Record: `type` is untrusted input and must not hit prototype keys.
 */
const LIVE_STARTUP_TYPES: ReadonlySet<RpcCommand["type"]> = new Set<RpcCommand["type"]>([
	"live_start",
	"live_connect",
	"live_stop",
	"live_mute",
]);

/**
 * Commands that skip the serial queue entirely; see {@link dispatchRpcInputFrame}.
 * (`prompt`, `steer`, `dictation_start`, `follow_up` and `steer_subagent` are also backgrounded
 * there, but start through the serial tail.) `btw_cancel` is synchronous and must overtake a `btw`
 * still starting or a long serial command; `abort_branch_summary` likewise overtakes the
 * `navigate_tree` whose summary it stops. `abort_bash` waits up to 5 s for the runs it stops, so it
 * runs beside the tail: two aborts do not wait in series, and serial frames do not wait behind it.
 * The four {@link LIVE_STARTUP_TYPES} are spread in, so each
 * reaches `handleCommand` as it is read and the four start their startup wait in read order (see
 * {@link waitsForStartup}).
 * A Set, not a Record: `type` is untrusted input and must not hit prototype keys.
 */
const BACKGROUND_COMMANDS: ReadonlySet<string> = new Set<RpcCommand["type"]>([
	"bash",
	"predict_word",
	...LIVE_STARTUP_TYPES,
	"btw_cancel",
	"abort_branch_summary",
	"abort_bash",
]);

/**
 * Dispatch a single parsed frame from the RPC input stream.
 *
 * Every {@link BACKGROUND_COMMANDS} type, and `prompt`, `steer`, `dictation_start`,
 * `follow_up` and `steer_subagent`, are dispatched in the background so the caller
 * can keep reading subsequent frames while one is still settling: a `bash` command
 * can run for a long time, and a `prompt`
 * command's response is held until the message is admitted, which can span
 * real wall-clock time (image normalization, a vision-model description call).
 * `steer_subagent` likewise holds its response until the subagent accepts the
 * message, which for a subagent between turns includes its whole
 * pre-`agent_start` setup. Backgrounding them lets a client send `abort_bash`
 * while a shell command runs, or `abort` (and `steer`/`follow_up`/`get_state`)
 * while a `prompt` or `steer_subagent` is still admitting. `predict_word` is
 * backgrounded too, so a cold prediction engine never stalls the command queue
 * behind a keystroke. `live_start`, `live_connect` and `dictation_start` respond only once
 * connected or recording, so they are backgrounded; `live_stop` and `live_mute` are backgrounded
 * with them so each of the four reaches `handleCommand` as it is read, which is what keeps them in
 * read order, and so a stop never waits behind the connect it cancels or behind an unrelated
 * serial command.
 * Response correlation is preserved via each command's `id`; ordering across
 * concurrent commands is not guaranteed and clients MUST match on `id`.
 *
 * @returns `undefined` when the frame was routed to a side-channel handler
 *   (extension UI response, host tool/URI frames) or dispatched in the
 *   background (every {@link BACKGROUND_COMMANDS} type, so `bash`, `predict_word`, the four
 *   `live_*` commands, `btw_cancel` and `abort_branch_summary`, plus `prompt`, `steer`,
 *   `dictation_start`, `follow_up` and `steer_subagent`). Otherwise a promise that
 *   resolves once the response for the command has been emitted via `output`.
 *   Errors from `handleCommand` on a command dispatched inline propagate; the
 *   caller is expected to wrap them.
 */
export function dispatchRpcInputFrame(parsed: unknown, deps: RpcInputFrameDeps): Promise<void> | undefined {
	if (dispatchRpcControlFrame(parsed, deps)) return undefined;
	// Regular RPC command. The transport contract states each remaining frame
	// is an {@link RpcCommand}; `handleCommand`'s `default` arm surfaces
	// unknown discriminants as an error response, so we do not shape-check
	// the union here.
	const command = parsed as RpcCommand;

	// `bash` can run for a long time, and `prompt`'s response is held until
	// admission (see PromptOptions.onPromptAdmitted), which can likewise span
	// real wall-clock time; `steer_subagent` waits for the subagent to accept.
	// Dispatch them in the background so a subsequent frame — `abort_bash` for
	// a running `bash`, or `abort`/`steer`/`follow_up`/`get_state` for an
	// admitting `prompt` — can be read and handled without waiting for the
	// earlier command to finish on its own. `predict_word` is backgrounded so a
	// cold prediction engine never stalls the command queue behind a keystroke.
	// The response is emitted when `handleCommand` resolves; clients correlate
	// via `command.id`.
	if (
		BACKGROUND_COMMANDS.has(command.type) ||
		command.type === "prompt" ||
		command.type === "steer" ||
		command.type === "dictation_start" ||
		command.type === "follow_up" ||
		command.type === "steer_subagent"
	) {
		const task = (async () => {
			try {
				deps.output(await deps.handleCommand(command));
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err);
				deps.output(deps.errorResponse(command.id, command.type, message));
			}
		})();
		deps.trackBackgroundTask?.(task);
		return undefined;
	}

	return (async () => {
		deps.output(await deps.handleCommand(command));
	})();
}

const USER_INPUT_TYPES: Record<string, true> = {
	prompt: true,
	steer: true,
	follow_up: true,
	abort_and_prompt: true,
};

const SESSION_CHANGE_TYPES: Record<string, true> = {
	new_session: true,
	switch_session: true,
	branch: true,
	fork: true,
	open_session: true,
};

/**
 * Held types an `abort` accepted while they waited withdraws: answered as cancelled instead of run.
 * Only the types whose success answer already carries the `cancelled` flag their hosts read today,
 * so the withdrawal invents no answer shape. `branch` is left out because its answer also carries
 * the selected `text`, and `open_session` because its answer also carries `resumed` and `sessionId`;
 * neither can be satisfied by `{ cancelled: true }` alone. They, and the held types with no
 * cancelled answer at all (`compact`, `goal`, `handoff` and the four live types), run when startup
 * ends whether or not an abort followed them. {@link STARTUP_HELD_TYPES} and {@link NUMBERED_TYPES}
 * both spread this one, so a withdrawn type can lose neither the hold the withdrawal runs inside
 * nor the number `isCurrent` reads against it. A Set, not a Record: `type` is untrusted input and
 * must not hit prototype keys.
 */
const ABORT_WITHDRAWN_HELD_TYPES: ReadonlySet<RpcCommand["type"]> = new Set<RpcCommand["type"]>([
	"new_session",
	"switch_session",
	"fork",
	"navigate_tree",
]);

/**
 * Types that always wait for startup, besides the `goal` ops {@link waitsForStartup} adds. The four
 * {@link ABORT_WITHDRAWN_HELD_TYPES} are spread in, so the withdrawal set cannot outgrow this one:
 * `handleCommand` withdraws a frame only inside the branch it enters when {@link waitsForStartup}
 * answers true, so a withdrawn type this set did not hold would never wait, and so would never be
 * withdrawn. Three of the four reach this set through
 * {@link SESSION_CHANGE_TYPES} as well, which is why the spread adds `navigate_tree` alone.
 * A Set, not a Record: `type` is untrusted input and must not hit prototype keys.
 */
const STARTUP_HELD_TYPES: ReadonlySet<string> = new Set<RpcCommand["type"]>([
	...(Object.keys(USER_INPUT_TYPES) as RpcCommand["type"][]),
	...(Object.keys(SESSION_CHANGE_TYPES) as RpcCommand["type"][]),
	"compact",
	...ABORT_WITHDRAWN_HELD_TYPES,
	"handoff",
	...LIVE_STARTUP_TYPES,
]);

/**
 * Types {@link RpcUserInputGate.accept} numbers, besides the `abort` and `abort_and_restore_queue`
 * frames it names there; `abort_and_prompt`, the third type it names, is one of the user-input
 * types spread in here. Spread from the two input records and from
 * {@link ABORT_WITHDRAWN_HELD_TYPES} so the withdrawal set cannot outgrow it: `isCurrent` answers
 * false both for a frame an abort invalidated and for a frame that was never numbered, so a
 * withdrawn type that is not numbered here reads as withdrawn on every startup read, with no abort
 * behind it. A Set, not a Record: `type` is untrusted input and must not hit prototype keys.
 */
const NUMBERED_TYPES: ReadonlySet<string> = new Set<string>([
	...Object.keys(USER_INPUT_TYPES),
	...Object.keys(SESSION_CHANGE_TYPES),
	...ABORT_WITHDRAWN_HELD_TYPES,
]);

/**
 * Whether `command` waits for startup to finish before {@link runRpcMode} runs it. Every other
 * command is answered while startup still runs, which is the point.
 *
 * A frame that starts a turn or changes the session waits because an extension's `input` handler
 * would otherwise run ahead of the `session_start` broadcast, and `reconcile` swaps the active tool
 * set under a turn already running. The rest wait for the same reason: `goal` creates, resumes,
 * pauses and clears the goal state `reconcile` is still settling, `compact` rewrites the message set
 * with a model call, `navigate_tree` opens with a session change, and `handoff` tears the session
 * down and writes a new one.
 *
 * All four live types wait, not only the two that open a session. `live_start` and `live_connect`
 * open a live session whose first delegation sends a main-session message with `triggerTurn`
 * (LiveSessionController#handleDelegation). `live_stop` and `live_mute` wait so that the four keep
 * their arrival order, and the hold orders them because all four are {@link BACKGROUND_COMMANDS}:
 * each reaches `handleCommand` as it is read and starts its wait on the one `startupSettled`
 * promise there, and promise reactions run in registration order, so the four resume in read
 * order. `RpcLiveBridge.start` publishes its controller before its first await, so a `live_stop`
 * that resumes after a `live_start` finds that controller while it is still connecting and cancels
 * it. Answered during startup instead, a `live_stop` finds no controller, does nothing and reports
 * success, and the held `live_start` then opens the host microphone after the host asked it to
 * stop.
 *
 * `goal` with op `get` only reads the goal, so it is answered during startup like any other read —
 * and it must be, since it is dispatched on the serial tail and would block every frame behind it.
 * `command.op` is untrusted input like `command.type`: compared as a string, never used as a key.
 */
function waitsForStartup(command: RpcCommand): boolean {
	if (command.type === "goal") return command.op !== "get";
	return STARTUP_HELD_TYPES.has(command.type);
}

/**
 * Orders user input and decides whether an accepted frame is still wanted.
 *
 * Every {@link NUMBERED_TYPES} frame, and every abort, gets a sequence number when it is accepted
 * (read from stdin), not when its handler runs. An abort invalidates input accepted before it
 * immediately. A session change invalidates input accepted before the change frame, and only once
 * the change succeeds: a vetoed change keeps that input, and input pipelined after the change still
 * runs in the new session.
 */
export class RpcUserInputGate {
	#tail: Promise<void> = Promise.resolve();
	#sequence = 0;
	#validFrom = 0;
	#acceptedAt = new WeakMap<object, number>();

	/** Call from {@link RpcInputDispatcher.dispatch} before the handler is queued. */
	accept(command: RpcCommand): void {
		const isAbort = isRpcAbort(command);
		if (!isAbort && !NUMBERED_TYPES.has(command.type)) return;
		const sequence = ++this.#sequence;
		this.#acceptedAt.set(command, sequence);
		if (isAbort) this.#validFrom = sequence;
	}

	/** A session change succeeded: invalidate input accepted before its frame. */
	commitSessionChange(command: RpcCommand): void {
		const sequence = this.#acceptedAt.get(command);
		if (sequence !== undefined && sequence > this.#validFrom) this.#validFrom = sequence;
	}

	/** False when an abort, or a successful session change, accepted after this frame invalidated it. */
	isCurrent(command: RpcCommand): boolean {
		const sequence = this.#acceptedAt.get(command);
		return sequence !== undefined && sequence >= this.#validFrom;
	}

	/** Run user-input work in accept order. The tail releases when `work` settles, not when a model turn ends. */
	enqueue<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(work, work);
		this.#tail = run.then(
			() => {},
			() => {},
		);
		return run;
	}
}

/** Whether `command` is one of the three abort frames. */
function isRpcAbort(command: RpcCommand): boolean {
	return command.type === "abort" || command.type === "abort_and_prompt" || command.type === "abort_and_restore_queue";
}

/**
 * Lets an `abort`, `abort_and_prompt` or `abort_and_restore_queue` frame reach a direct `compact` or `handoff` that the
 * serial queue holds it behind.
 *
 * The pass keeps its place, so every frame behind it still waits for its answer. An abort frame read after the pass's
 * frame stops the pass at once: as it is read when the pass runs, or before the pass touches the session when it was
 * read while the pass still waited. The abort frame itself then runs in its own place. An abort read while startup
 * still runs stops nothing: startup's held `compact` and `handoff` run whether or not an abort followed them.
 *
 * `abort_and_restore_queue` takes the queued input back only in its own place, after any earlier frame that edits that
 * queue. So before it stops a pass it holds back every delivery of that input ({@link QueuedDeliveryHold}), or the
 * stopped pass's cleanup, or a prompt its barrier released, would send it to the model first. One hold per restore
 * frame, however many passes that frame stops; {@link releaseFor} ends it once the frame has run.
 *
 * A running pass stops through its maintenance record: the signal {@link begin} returns is one the pass takes its
 * record with, so aborting it cancels the record.
 */
export class RpcDirectPasses {
	#sequence = 0;
	readonly #readAt = new WeakMap<object, number>();
	/** The number the latest `abort` or `abort_and_prompt` read after startup was read at. */
	#lastAbortAt = 0;
	/** The latest `abort_and_restore_queue` read after startup, with the number it was read at. */
	#lastRestore: { command: RpcCommand; sequence: number } | undefined;
	/** The direct pass running now: the number its frame was read at, and the controller that stops it. */
	#running: { sequence: number; controller: AbortController } | undefined;
	/** Each restore frame's hold on queued delivery, until {@link releaseFor} ends it. */
	readonly #restoreHolds = new WeakMap<object, QueuedDeliveryHold>();
	/** The same holds, enumerable, so {@link releaseHolds} can end the ones no frame will run for. */
	readonly #liveHolds = new Set<QueuedDeliveryHold>();
	/** Set by {@link releaseHolds}: the holds have been swept, and no later pass may take one. */
	#swept = false;
	readonly #holdQueuedDelivery: () => QueuedDeliveryHold;

	constructor(holdQueuedDelivery: () => QueuedDeliveryHold) {
		this.#holdQueuedDelivery = holdQueuedDelivery;
	}

	/** Call as each frame is read, before it is queued. */
	accept(command: RpcCommand, startupComplete: boolean): void {
		// `isRecord` because a frame is untrusted input: a primitive one cannot key a weak collection.
		if (!isRecord(command)) return;
		const sequence = ++this.#sequence;
		this.#readAt.set(command, sequence);
		if (!startupComplete) return;
		if (command.type === "abort" || command.type === "abort_and_prompt") {
			this.#lastAbortAt = sequence;
			this.#stop();
		} else if (command.type === "abort_and_restore_queue") {
			this.#lastRestore = { command, sequence };
			this.#stop(command);
		}
	}

	/**
	 * A direct pass is about to start: the signal it takes its maintenance record with. It is already aborted when an
	 * abort was read after the pass's frame, and the pass must then not start.
	 */
	begin(command: RpcCommand): AbortSignal {
		const controller = new AbortController();
		const sequence = this.#readAt.get(command) ?? this.#sequence;
		this.#running = { sequence, controller };
		const restore = this.#lastRestore;
		// A restore frame read after this one holds the queue before it stops the pass, as it does while one runs.
		if (restore && restore.sequence > sequence) this.#stop(restore.command);
		else if (this.#lastAbortAt > sequence) controller.abort(USER_INTERRUPT_LABEL);
		return controller.signal;
	}

	/** The pass whose signal this is answered. */
	end(signal: AbortSignal): void {
		if (this.#running?.controller.signal === signal) this.#running = undefined;
	}

	/**
	 * End `command`'s hold on queued delivery, if it took one and it is still up. Call once the frame has run,
	 * whatever its outcome; a disconnect that ended every hold first leaves nothing to end here.
	 */
	releaseFor(command: RpcCommand): void {
		if (!isRecord(command)) return;
		const hold = this.#restoreHolds.get(command);
		this.#restoreHolds.delete(command);
		if (!hold || !this.#liveHolds.delete(hold)) return;
		hold.release();
	}

	/**
	 * End every hold still up: the frames that took them will never run (the client is gone). The sweep is final,
	 * so a pass that reaches its turn afterwards takes no hold: nothing would be left to end it, and the
	 * {@link accept} path after a sweep rests on that alone, with no refusal at the call site covering it.
	 *
	 * The set is emptied before a single hold is released: a `releaseFor` that re-enters from inside `release()`
	 * would otherwise still find its hold here and end it a second time.
	 */
	releaseHolds(): void {
		this.#swept = true;
		const holds = [...this.#liveHolds];
		this.#liveHolds.clear();
		for (const hold of holds) hold.release();
	}

	/**
	 * Stop the pass running now. For a restore frame, hold queued delivery first, once per frame, also when the pass
	 * is already stopping from an earlier abort: its cleanup still delivers the input the restore is about to take.
	 */
	#stop(restore?: RpcCommand): void {
		const running = this.#running;
		if (!running) return;
		if (restore && isRecord(restore) && !this.#swept && !this.#restoreHolds.has(restore)) {
			const hold = this.#holdQueuedDelivery();
			this.#restoreHolds.set(restore, hold);
			this.#liveHolds.add(hold);
		}
		if (!running.controller.signal.aborted) running.controller.abort(USER_INTERRUPT_LABEL);
	}
}

/** Starts prompts, steers, follow-ups, `dictation_start` and `steer_subagent` after earlier
 * ordinary commands, without awaiting admission. Control frames and every
 * {@link BACKGROUND_COMMANDS} type dispatch immediately (see {@link dispatchRpcInputFrame}).
 * `acceptInput` runs synchronously in {@link dispatch}, before the handler is queued, so an abort
 * can invalidate a frame that has not started yet. */
export class RpcInputDispatcher {
	#tail: Promise<void> = Promise.resolve();
	#tasks = new Set<Promise<void>>();
	readonly #deps: RpcInputFrameDeps;
	readonly #afterSerialCommand: (() => Promise<void>) | undefined;
	readonly #acceptInput: ((command: RpcCommand) => void) | undefined;

	constructor(options: {
		deps: RpcInputFrameDeps;
		afterSerialCommand?: () => Promise<void>;
		acceptInput?: (command: RpcCommand) => void;
	}) {
		this.#deps = options.deps;
		this.#afterSerialCommand = options.afterSerialCommand;
		this.#acceptInput = options.acceptInput;
	}

	/** Accept a parsed input frame without blocking the stdin reader. */
	dispatch(parsed: unknown): void {
		try {
			if (dispatchRpcControlFrame(parsed, this.#deps)) return;
			const command = parsed as RpcCommand;
			this.#acceptInput?.(command);
			// Every BACKGROUND_COMMANDS type keeps its immediate side channel. Prompts,
			// steers, follow-ups, dictation_start and steer_subagent start through the
			// serial tail, but dispatchRpcInputFrame backgrounds their admission.
			if (BACKGROUND_COMMANDS.has(command.type)) {
				dispatchRpcInputFrame(command, this.#deps);
				return;
			}

			const task = this.#tail.then(
				() => this.#dispatchSerialCommand(command),
				() => this.#dispatchSerialCommand(command),
			);
			this.#tail = task.catch(() => {});
			this.#tasks.add(task);
			void task.finally(() => {
				this.#tasks.delete(task);
			});
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(undefined, "parse", `Failed to parse command: ${message}`));
		}
	}

	/** Await every accepted serial command, including commands queued before EOF. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	async #dispatchSerialCommand(command: RpcCommand): Promise<void> {
		try {
			const awaited = dispatchRpcInputFrame(command, this.#deps);
			if (awaited) await awaited;
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(command.id, command.type, message));
		} finally {
			await this.#afterSerialCommand?.();
		}
	}
}

/**
 * Coordinates deferred shutdown with in-flight background input tasks.
 *
 * `pi.shutdown()` from an extension only *requests* shutdown; the process must
 * not exit while a background-dispatched command (every {@link BACKGROUND_COMMANDS} type, plus
 * `prompt`, `steer`, `dictation_start`, `follow_up` and `steer_subagent`, see
 * {@link dispatchRpcInputFrame}) still owes the client a response frame. The
 * coordinator tracks those tasks, re-checks the shutdown request whenever one
 * settles (covering a shutdown requested mid-command with no follow-up client
 * frame), and drains every tracked task before invoking `performShutdown`.
 * `onShutdownRequested` runs once before that drain, so a task waiting on
 * work outside the client's control (a steer waiting for a subagent's next
 * turn) can end instead of holding the shutdown.
 * The shutdown sequence is latched so concurrent triggers (input loop and
 * settling tasks) run it exactly once.
 */
export class RpcShutdownCoordinator {
	#tasks = new Set<Promise<void>>();
	#shutdown: Promise<void> | undefined;
	readonly #isShutdownRequested: () => boolean;
	readonly #performShutdown: () => Promise<void>;
	readonly #onShutdownRequested: (() => void) | undefined;

	constructor(options: {
		isShutdownRequested: () => boolean;
		performShutdown: () => Promise<void>;
		onShutdownRequested?: () => void;
	}) {
		this.#isShutdownRequested = options.isShutdownRequested;
		this.#performShutdown = options.performShutdown;
		this.#onShutdownRequested = options.onShutdownRequested;
	}

	/**
	 * Track a background input task. When it settles it is untracked and the
	 * shutdown request is re-checked, so a deferred shutdown fires even when
	 * no further client frames arrive.
	 */
	track(task: Promise<void>): void {
		this.#tasks.add(task);
		void task.finally(() => {
			this.#tasks.delete(task);
			// Fire-and-forget: performShutdown ends the process. Rejections are
			// not expected — hook errors are caught inside extensionRunner.emit,
			// and background tasks catch their own dispatch errors.
			void this.checkShutdownRequested();
		});
	}

	/** Await every tracked task, including tasks tracked while draining. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	/**
	 * If shutdown was requested, drain background tasks (so every owed
	 * response frame is written) before running the shutdown sequence.
	 */
	checkShutdownRequested(): Promise<void> {
		if (!this.#shutdown) {
			if (!this.#isShutdownRequested()) return Promise.resolve();
			this.#onShutdownRequested?.();
			this.#shutdown = this.drain().then(() => this.#performShutdown());
		}
		return this.#shutdown;
	}
}

/** UTF-8 JSON size of `value`, as compared against `RpcFrameEncoder.maxResponseBytes`. */
function encodedBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

/**
 * Build the `remove_queued_message` response within `maxBytes`. The message is already removed,
 * so an oversized response must not become a transport-limit error that loses it: its images are
 * omitted instead (`imagesDropped`).
 */
export function fitRemoveQueuedMessageResponse(
	id: string | undefined,
	removed: RestoredQueuedMessage | undefined,
	maxBytes: number,
): RpcResponse {
	const response = (data: RpcRemoveQueuedMessageResult): RpcResponse => ({
		id,
		type: "response",
		command: "remove_queued_message",
		success: true,
		data,
	});
	if (!removed?.images) return response({ removed: removed !== undefined });
	const full = response({ removed: true, images: removed.images });
	return encodedBytes(full) <= maxBytes ? full : response({ removed: true, imagesDropped: true });
}

/**
 * Build the `abort_and_restore_queue` response within `maxBytes`. The queue is already withdrawn,
 * so an oversized response must not become a transport-limit error that loses it: images go first
 * (`imagesDropped`, keeping every text), then the newest entries (`truncated`, keeping an
 * oldest-first prefix of steering then follow-ups).
 */
export function fitAbortAndRestoreQueueResponse(
	id: string | undefined,
	restored: RpcAbortAndRestoreQueueResult,
	maxBytes: number,
): RpcResponse {
	const response = (data: RpcAbortAndRestoreQueueResult): RpcResponse => ({
		id,
		type: "response",
		command: "abort_and_restore_queue",
		success: true,
		data,
	});
	const full = response(restored);
	if (encodedBytes(full) <= maxBytes) return full;
	const imagesDropped = [...restored.steering, ...restored.followUp].some(entry => entry.images?.length);
	const flags = imagesDropped ? { imagesDropped: true as const } : {};
	const textOnly = {
		steering: restored.steering.map(({ text }) => ({ text })),
		followUp: restored.followUp.map(({ text }) => ({ text })),
	};
	if (imagesDropped) {
		const withoutImages = response({ ...textOnly, ...flags });
		if (encodedBytes(withoutImages) <= maxBytes) return withoutImages;
	}
	const fitted: RpcAbortAndRestoreQueueResult = { steering: [], followUp: [], ...flags, truncated: true };
	// Exact: each entry adds its own JSON plus a comma after the first in its array.
	let remaining = maxBytes - encodedBytes(response(fitted));
	for (const queue of ["steering", "followUp"] as const) {
		for (const entry of textOnly[queue]) {
			const cost = encodedBytes(entry) + (fitted[queue].length > 0 ? 1 : 0);
			if (cost > remaining) return response(fitted);
			fitted[queue].push(entry);
			remaining -= cost;
		}
	}
	return response(fitted);
}

export type RpcSubagentResetRegistry = Pick<RpcSubagentRegistry, "clear">;

function clearRpcSubagentsAfterCommit(
	registry: RpcSubagentResetRegistry | undefined,
	failures: FailuresAfterCommit,
): void {
	if (!registry) return;
	const report = { moved: () => "Changed the active session", transition: "subagent roster reset" };
	const record = (error: unknown) => recordRpcStepFailure(failures, report, error);
	try {
		registry.clear(record);
	} catch (error) {
		record(error);
	}
}

/**
 * Handle RPC `cancel_subagent`: hard-kill one of this session's running
 * subagents through the same path as the Agent Hub / collab `kill` command.
 * Aborting the live turn and releasing the registry ref as an `aborted`
 * tombstone settles the owning `task` call (foreground or background) with an
 * aborted result, and disposing the session stops its nested children and
 * its own async jobs.
 *
 * Reaches a subagent this session lists as running or pending whose ref is
 * `running`, or `idle` between two turns of a run still being driven, as a
 * synchronous subagent waiting for its own jobs is (see
 * {@link resolveOwnedLiveSubagent}). Returns `false` (a
 * no-op) for unknown, finished, cancelled or other sessions' subagents, and
 * for an idle one whose result was accepted or whose run already ended, so
 * hosts can treat cancelling a vanished subagent as success. Rejects when the
 * tombstone cannot be persisted or the abort fails; the subagent is still
 * detached and disposed.
 */
export async function handleRpcCancelSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
): Promise<boolean> {
	const owned = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (!owned) return false;
	// Start the release first: it publishes the `aborted` tombstone synchronously,
	// so the executor cannot accept the run's result (flipping the ref to idle)
	// while the abort below is still settling. Settle both together so a failed
	// tombstone write is reported here instead of escaping as an unhandled
	// rejection while the abort is pending.
	const [released, aborted] = await Promise.allSettled([
		AgentLifecycleManager.global().release(subagentId, owned.ref, { tombstone: true }),
		owned.session.abort({ reason: USER_INTERRUPT_LABEL }),
	]);
	if (released.status === "rejected") throw released.reason;
	if (aborted.status === "rejected") throw aborted.reason;
	return released.value;
}

/** Roster surface the subagent steer reads: the snapshot and its change notifications. */
export type RpcSteerSubagentRegistry = Pick<RpcSubagentRegistry, "getSubagents" | "onChange">;

/**
 * Handle RPC `steer_subagent`: send the host's message to a subagent this
 * session lists as running in `get_subagents`, as its user. The message is
 * recorded in the subagent's transcript, never attributed to the parent.
 *
 * The message goes to the subagent's own session, after
 * `AgentLifecycleManager.ensureLive`, as
 * `prompt(message, { streamingBehavior: "steer", idleSteer })`, and that
 * session decides, when the message reaches it, whether the subagent is
 * mid-turn or between turns (`PromptOptions.idleSteer`). The main
 * thread's view of the session never decides: for a subagent homed on a
 * worker it is a mirror the worker's reports update after the fact.
 *
 * A mid-turn subagent is steered the same way Agent Hub chat does: it takes
 * the message at its next step boundary, and extension, custom and file slash
 * commands run and prompt templates expand as in Agent Hub chat (unlike RPC
 * `steer`, which rejects extension commands). Resolves once its `prompt()`
 * resolves, with the message queued into the running turn.
 *
 * A subagent between turns (a synchronous subagent waiting for its own jobs,
 * or one its executor still sets up before its first prompt, whose ref
 * already reads running) holds the message as a next-run steer instead, and
 * the steer resolves once its next run takes it; see
 * {@link steerOwnedSubagent}.
 *
 * An idle one whose result the parent already accepted, or whose run already
 * ended, is refused, as is an unknown, finished, cancelled or other session's
 * subagent (see {@link resolveOwnedLiveSubagent}). A live ref holds its
 * session, so `ensureLive` never revives here; it only cancels an in-flight
 * idle park.
 *
 * A refusal — including a prompt dropped by an abort, disposal or usage
 * preflight — is returned as the error. Returns an error message, or
 * `undefined` once accepted.
 *
 * `shutdown` aborts when the RPC session shuts down: a steer still waiting
 * between turns then takes its message back and answers an error, unless a
 * run already holds the message; the take-back then waits for that run, and
 * the steer answers success if the run takes the message.
 */
export async function handleRpcSteerSubagent(
	subagentRegistry: RpcSteerSubagentRegistry,
	subagentId: string,
	message: string,
	shutdown?: AbortSignal,
): Promise<string | undefined> {
	const notRunning = `Subagent not running: ${subagentId}`;
	const owned = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (!owned) return notRunning;
	let session: AgentSessionHandle;
	try {
		session = await AgentLifecycleManager.global().ensureLive(subagentId);
	} catch {
		return notRunning;
	}
	// ensureLive awaits; the id may now belong to a different (same-name) agent,
	// or the subagent may have finished in the meantime.
	const current = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (current?.ref !== owned.ref || current.session !== session) return notRunning;
	return steerOwnedSubagent(subagentRegistry, subagentId, current, message, shutdown);
}

/**
 * Send a steer to a reachable subagent's session, which queues it into its
 * running turn, or, idle between turns, holds it as a next-run steer
 * (`SteerOptions.holdUntilNextRun`): starting a turn there would race the
 * prompt its executor sends next (a yield reminder) into `AgentBusyError`.
 * The executor's next prompt, or the turn a finished job's result starts,
 * carries a held message into its first model call. Like RPC `steer`, a held
 * message rejects extension commands and expands prompt templates.
 *
 * A message queued into the running turn answers success once queued, when
 * the prompt resolves. A held message is named (`SteerOptions.queueId`)
 * and followed by its own identity, never by its text or timestamp: two
 * steers of the same text sent in one millisecond are two messages. It
 * answers success once a run takes exactly this message into its context
 * (`SteerOptions.onTaken`, reported by the subagent's session, wherever it is
 * homed). When the subagent stops being reachable first (its result
 * accepted, cancelled, aborted, or its run ended without another turn), or
 * `shutdown` aborts, exactly this message is taken back off the queue, so no
 * later turn delivers it, and the steer answers an error. A run that took the
 * message off the queue but not yet into its context holds it: the take-back
 * waits for that run, and the steer answers success if the run takes the
 * message, or an error once the take-back removes the message the run put
 * back. A message neither taken back nor seen delivered (someone else removed
 * it, or the session is gone) answers an error too.
 */
async function steerOwnedSubagent(
	subagentRegistry: RpcSteerSubagentRegistry,
	subagentId: string,
	owned: RpcOwnedSubagent,
	message: string,
	shutdown: AbortSignal | undefined,
): Promise<string | undefined> {
	const runEnded = `Subagent's run ended before the message reached it: ${subagentId}`;
	// A shutdown already under way sends nothing.
	if (shutdown?.aborted) return runEnded;
	let held = false;
	let delivered = false;
	const outcome = Promise.withResolvers<"delivered" | "ended">();
	const end = () => outcome.resolve("ended");
	const checkReachable = () => {
		const current = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
		if (current?.ref !== owned.ref || current.session !== owned.session) end();
	};
	// Subscribe before sending, so a shutdown or an end of the run that lands
	// while the message is held cannot be missed.
	shutdown?.addEventListener("abort", end, { once: true });
	const unsubscribers = [
		subagentRegistry.onChange(checkReachable),
		AgentRegistry.global().onChange(checkReachable),
		() => shutdown?.removeEventListener("abort", end),
	];
	try {
		const idleSteer: IdleSteerOptions = {
			queueId: crypto.randomUUID(),
			onTaken: () => {
				delivered = true;
				outcome.resolve("delivered");
			},
			onHeld: () => {
				held = true;
			},
		};
		try {
			await owned.session.prompt(message, {
				streamingBehavior: "steer",
				throwOnDrop: true,
				idleSteer,
				origin: "outside",
			});
		} catch (err) {
			return `Subagent refused the message: ${err instanceof Error ? err.message : String(err)}`;
		}
		// The session reports a hold before its prompt resolves, wherever it is homed.
		if (!held) return undefined;
		checkReachable();
		if ((await outcome.promise) === "delivered") return undefined;
		let withdrawn = false;
		try {
			withdrawn = await owned.session.removeQueuedMessage({ queueId: idleSteer.queueId }, "steering");
		} catch (err) {
			logger.debug("steer_subagent could not take back a queued message", { subagentId, error: String(err) });
		}
		if (withdrawn) return runEnded;
		// The session reports a run taking the message before it answers the
		// take-back, so a delivery that raced the end of the run is known by now.
		if (delivered) return undefined;
		return `The message was not delivered to subagent: ${subagentId}`;
	} finally {
		for (const unsubscribe of unsubscribers) unsubscribe();
	}
}

export async function handleRpcSessionChange(
	session: RpcSessionChangeSession,
	command: RpcSessionChangeCommand,
	subagentRegistry?: RpcSubagentResetRegistry,
	requestedModel?: Model,
	/** Where the transition records its failures after the commit; the command case passes its own, to add its steps'. */
	failuresAfterCommit = new FailuresAfterCommit(),
): Promise<RpcSessionChangeResult> {
	const finish = <T extends RpcSessionChangeData>(data: T) => {
		if (!data.cancelled) clearRpcSubagentsAfterCommit(subagentRegistry, failuresAfterCommit);
		return withFailuresAfterCommit(data, failuresAfterCommit);
	};
	switch (command.type) {
		case "new_session": {
			const options = command.parentSession
				? { parentSession: command.parentSession, failuresAfterCommit }
				: { failuresAfterCommit };
			const cancelled = !(await session.newSession(options));
			return { type: "new_session", data: finish({ cancelled }) };
		}

		case "switch_session": {
			const options = requestedModel ? { model: requestedModel, failuresAfterCommit } : { failuresAfterCommit };
			const cancelled = !(await session.switchSession(command.sessionPath, options));
			return { type: "switch_session", data: finish({ cancelled }) };
		}

		case "branch": {
			const result = await session.branch(command.entryId, { failuresAfterCommit });
			return { type: "branch", data: finish({ text: result.selectedText, cancelled: result.cancelled }) };
		}

		case "fork": {
			// RPC forks are snapshots: refuse while work could still write into the transcript.
			// fork() rechecks after its awaits; interactive /fork keeps carrying running bash across.
			const cancelled = !(await session.fork(command.entryId, { requireIdle: true, failuresAfterCommit }));
			return { type: "fork", data: finish({ cancelled }) };
		}
	}
	throw new Error("Unsupported RPC session change command");
}

/** `requestedModel` is optional: a host that records no requested model compares the model it serves. */
export type RpcOpenSessionSession = Pick<
	AgentSession,
	"newSession" | "switchSession" | "sessionFile" | "sessionId" | "messages" | "model" | "setModel"
> &
	Partial<Pick<AgentSession, "requestedModel">>;

/**
 * Continue the newest non-empty session in `sessionDir`, or start a fresh one
 * there — the runtime equivalent of `--session-dir <dir> --continue`, so a host
 * can bind a pre-spawned process to a conversation it keys by directory. Like
 * `--continue`, it opens the copy the conversation went on in when that session
 * moved off its file (see {@link findMostRecentSessionWithContinuation}).
 * Reopening the session that is already active is a no-op and does not abort a run.
 *
 * With `model`, the session uses that model instead of its saved one, like an
 * explicit `--model`; otherwise a saved model that cannot be restored fails the
 * switch (see {@link AgentSession.switchSession}). The open commits when the switch
 * or the new session does; selecting `model` for a new session is a step after that
 * commit, so a selection that fails leaves the new session open and is reported in
 * `failuresAfterCommit`, as the open's other steps are. The model's credentials were
 * checked before the open, when it was resolved from the available models.
 *
 * @throws Error when the process runs without session persistence (`--no-session`).
 */
export async function openRpcSession(
	session: RpcOpenSessionSession,
	sessionDir: string,
	subagentRegistry?: RpcSubagentResetRegistry,
	model?: Model,
	/** As {@link handleRpcSessionChange}'s. */
	failuresAfterCommit = new FailuresAfterCommit(),
): Promise<RpcOpenSessionResult> {
	if (!session.sessionFile) throw new Error("open_session requires session persistence (omit --no-session)");
	const dir = path.resolve(sessionDir);
	const recent = await findMostRecentSessionWithContinuation(dir);
	const latest = recent ? (recent.continuation?.session.path ?? recent.path) : null;
	const current = path.resolve(session.sessionFile);
	const alreadyOpen = latest
		? current === path.resolve(latest)
		: path.dirname(current) === dir && session.messages.length === 0;
	let cancelled = false;
	if (!alreadyOpen) {
		cancelled = latest
			? !(await session.switchSession(latest, model ? { model, failuresAfterCommit } : { failuresAfterCommit }))
			: !(await session.newSession({ sessionDir: dir, failuresAfterCommit }));
		if (!cancelled) clearRpcSubagentsAfterCommit(subagentRegistry, failuresAfterCommit);
	}
	// A resumed session is bound to the model by the switch; an already-open or
	// fresh one selects it as `set_model` would, unless the session already asks for that route.
	const requested = session.requestedModel ?? session.model;
	if (
		!cancelled &&
		model &&
		(!requested || formatModelStringWithRouting(requested) !== formatModelStringWithRouting(model))
	) {
		if (alreadyOpen) {
			// Nothing was opened: a selection that fails fails the command, as `set_model` does.
			await session.setModel(model);
		} else {
			try {
				await session.setModel(model);
			} catch (error) {
				failuresAfterCommit.add(
					latest
						? failureAfterCommitMessage(`Switched to session ${session.sessionId}`, "switch", error)
						: failureAfterCommitMessage(`Started new session ${session.sessionId}`, "new session", error),
				);
			}
		}
	}
	return withFailuresAfterCommit(
		{
			cancelled,
			resumed: !cancelled && latest !== null,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
		},
		failuresAfterCommit,
	);
}

type RpcModelLookupSession = Pick<AgentSession, "getAvailableModels" | "modelRegistry">;

/**
 * The available model with exactly this provider and id. Models missing from
 * the current catalog wait for in-flight background discovery first: on cold
 * start, discovery-backed providers (proxy / ollama / etc.) populate seconds
 * after session ready. Catalog hits skip the wait, so the RPC queue is not
 * stalled behind unrelated discovery.
 */
async function findRpcModel(session: RpcModelLookupSession, provider: string, modelId: string) {
	const find = () => session.getAvailableModels().find(m => m.provider === provider && m.id === modelId);
	const model = find();
	if (model) return model;
	await session.modelRegistry.awaitBackgroundRefresh();
	return find();
}

/** The optional `provider`/`modelId` pair of `open_session` or `switch_session`, validated like `set_model`. */
async function resolveRequestedRpcModel(
	session: RpcModelLookupSession,
	command: { provider?: string; modelId?: string },
): Promise<Model | undefined> {
	const { provider, modelId } = command;
	if (provider === undefined && modelId === undefined) return undefined;
	if (provider === undefined || modelId === undefined) throw new Error("provider and modelId must be given together");
	const model = await findRpcModel(session, provider, modelId);
	if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
	return model;
}

function normalizeHostToolDefinitions(tools: RpcHostToolDefinition[]): RpcHostToolDefinition[] {
	return tools.map((tool, index) => {
		const name = typeof tool.name === "string" ? tool.name.trim() : "";
		if (!name) {
			throw new Error(`Host tool at index ${index} must provide a non-empty name`);
		}
		const description = typeof tool.description === "string" ? tool.description.trim() : "";
		if (!description) {
			throw new Error(`Host tool "${name}" must provide a non-empty description`);
		}
		if (!tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters)) {
			throw new Error(`Host tool "${name}" must provide a JSON Schema object`);
		}
		const label = typeof tool.label === "string" && tool.label.trim() ? tool.label.trim() : name;
		return {
			name,
			label,
			description,
			parameters: tool.parameters,
			hidden: tool.hidden === true,
			loadMode: defaultLoadModeForToolName(name, tool.loadMode),
			readsSkillUris: tool.readsSkillUris,
		};
	});
}

function parseValueDialogResponse(
	response: RpcExtensionUIResponse,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): string | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions?.onTimeout?.();
		return undefined;
	}
	if ("value" in response) return response.value;
	return undefined;
}

function shouldEmitRpcTitles(): boolean {
	const raw = $env.PI_RPC_EMIT_TITLE;
	if (!raw) return false;
	const normalized = raw.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isSubagentSubscriptionLevel(value: unknown): value is RpcSubagentSubscriptionLevel {
	return value === "off" || value === "progress" || value === "events";
}

/** Sends an RPC select request while retaining aligned option descriptions. */
export function requestRpcSelect(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const labels = new Array<string>(options.length);
	let optionDetails: RpcExtensionUISelectOptionDetail[] | undefined;
	for (let index = 0; index < options.length; index++) {
		const option = options[index]!;
		labels[index] = getExtensionUISelectOptionLabel(option);
		if (typeof option === "string") continue;
		const description = option.description?.trim();
		if (!description) continue;
		optionDetails ??= Array.from({ length: options.length }, () => ({}));
		optionDetails[index] = { description };
	}

	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		undefined,
		{
			method: "select",
			title,
			options: labels,
			...(optionDetails ? { optionDetails } : {}),
			timeout: dialogOptions?.timeout,
		},
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Sends an RPC input request, passing optional secret masking and timeout metadata. */
export function requestRpcInput(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	placeholder?: string,
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		undefined,
		{
			method: "input",
			title,
			placeholder,
			timeout: dialogOptions?.timeout,
			...(dialogOptions?.secret !== undefined ? { secret: dialogOptions.secret } : {}),
		},
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Validates `ask` answers against the questions; any mismatch throws instead of guessing. */
function parseAskDialogResponse(
	response: RpcExtensionUIResponse,
	questions: ExtensionAskDialogQuestion[],
	dialogOptions: ExtensionUIDialogOptions,
): ExtensionAskDialogSubmitResult | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions.onTimeout?.();
		return undefined;
	}
	const answers: unknown = "answers" in response ? response.answers : undefined;
	if (!Array.isArray(answers) || answers.length !== questions.length) {
		throw new Error(`Ask dialog response must carry ${questions.length} answers in question order`);
	}
	return {
		kind: "submit",
		results: questions.map((question, index) => {
			const answer: unknown = answers[index];
			if (!isRecord(answer) || answer.id !== question.id) {
				throw new Error(`Ask dialog answer ${index} must have id ${JSON.stringify(question.id)}`);
			}
			const labels = question.options.map(option => option.label);
			const multi = question.multi ?? false;
			const { selectedOptions, customInput } = answer;
			if (!Array.isArray(selectedOptions)) {
				throw new Error(`Ask dialog answer ${JSON.stringify(question.id)} must carry a selectedOptions array`);
			}
			const selected: string[] = [];
			for (const label of selectedOptions) {
				if (typeof label !== "string" || !labels.includes(label)) {
					throw new Error(
						`Ask dialog answer ${JSON.stringify(question.id)} selected unknown option ${JSON.stringify(label)}`,
					);
				}
				if (selected.includes(label)) {
					throw new Error(
						`Ask dialog answer ${JSON.stringify(question.id)} selected ${JSON.stringify(label)} twice`,
					);
				}
				selected.push(label);
			}
			if (customInput !== undefined && typeof customInput !== "string") {
				throw new Error(`Ask dialog answer ${JSON.stringify(question.id)} customInput must be a string`);
			}
			const custom = customInput?.trim() || undefined;
			if (!multi && (selected.length > 1 || (selected.length > 0 && custom !== undefined))) {
				throw new Error(
					`Ask dialog answer ${JSON.stringify(question.id)} is single-select but carries more than one answer`,
				);
			}
			return {
				id: question.id,
				question: question.question,
				options: labels,
				multi,
				selectedOptions: selected,
				customInput: custom,
			};
		}),
	};
}

/** Sends all ask questions as one RPC `ask` dialog; a timeout answers every question with its recommended option. */
export async function requestRpcAskDialog(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	questions: ExtensionAskDialogQuestion[],
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<ExtensionAskDialogResult | undefined> {
	let timedOut = false;
	const opts: ExtensionUIDialogOptions = {
		...dialogOptions,
		onTimeout: () => {
			timedOut = true;
			dialogOptions?.onTimeout?.();
		},
	};
	const result = await requestRpcDialog(
		pendingRequests,
		output,
		opts,
		undefined,
		{ method: "ask", questions, timeout: dialogOptions?.timeout },
		response => parseAskDialogResponse(response, questions, opts),
	);
	return timedOut ? timedOutAskDialogResult(questions) : result;
}

export function requestRpcEditor(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	prefill?: string,
	dialogOptions?: ExtensionUIDialogOptions,
	editorOptions?: { promptStyle?: boolean },
): Promise<string | undefined> {
	if (dialogOptions?.signal?.aborted) return Promise.resolve(undefined);

	const id = Snowflake.next() as string;
	const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
	let settled = false;

	const cleanup = () => {
		dialogOptions?.signal?.removeEventListener("abort", onAbort);
		pendingRequests.delete(id);
	};
	const finish = (value: string | undefined) => {
		if (settled) return;
		settled = true;
		cleanup();
		resolve(value);
	};
	const fail = (error: Error) => {
		if (settled) return;
		settled = true;
		cleanup();
		reject(error);
	};
	const onAbort = () => {
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
		finish(undefined);
	};

	dialogOptions?.signal?.addEventListener("abort", onAbort, { once: true });
	pendingRequests.set(id, {
		resolve: response => {
			if ("cancelled" in response && response.cancelled) {
				finish(undefined);
			} else if ("value" in response) {
				finish(response.value);
			} else {
				finish(undefined);
			}
		},
		reject: fail,
	});
	output({
		type: "extension_ui_request",
		id,
		method: "editor",
		title,
		prefill,
		promptStyle: editorOptions?.promptStyle,
	} as RpcExtensionUIRequest);
	return promise;
}

/** Sends an RPC extension dialog and cancels the remote presentation when its signal aborts. */
export function requestRpcDialog<T>(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	opts: ExtensionUIDialogOptions | undefined,
	defaultValue: T,
	request: Record<string, unknown>,
	parseResponse: (response: RpcExtensionUIResponse) => T,
): Promise<T> {
	if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

	const id = Snowflake.next() as string;
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	let timeoutId: NodeJS.Timeout | undefined;

	const cleanup = () => {
		clearTimeout(timeoutId);
		opts?.signal?.removeEventListener("abort", onAbort);
		pendingRequests.delete(id);
	};
	// Tells the host to close a dialog omp has already settled, so a late answer
	// cannot look actionable after abort or timeout.
	const cancelHostDialog = () =>
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
	const onAbort = () => {
		cancelHostDialog();
		cleanup();
		resolve(defaultValue);
	};
	opts?.signal?.addEventListener("abort", onAbort, { once: true });

	if (opts?.timeout !== undefined) {
		timeoutId = setTimeout(() => {
			opts.onTimeout?.();
			cancelHostDialog();
			cleanup();
			resolve(defaultValue);
		}, opts.timeout);
	}

	pendingRequests.set(id, {
		resolve: response => {
			cleanup();
			try {
				resolve(parseResponse(response));
			} catch (err) {
				reject(err);
			}
		},
		reject,
	});
	output({ type: "extension_ui_request", id, ...request } as RpcExtensionUIRequest);
	return promise;
}
/**
 * Applies a queue-mode RPC command to the calling session only. Owns the
 * `persist: false` contract (#11555) in one place so no dispatcher arm can
 * silently restore machine-global writes.
 */
export function applyRpcQueueModeCommand(session: AgentSession, command: RpcQueueModeCommand): void {
	switch (command.type) {
		case "set_steering_mode":
			session.setSteeringMode(command.mode, false);
			break;
		case "set_follow_up_mode":
			session.setFollowUpMode(command.mode, false);
			break;
		case "set_interrupt_mode":
			session.setInterruptMode(command.mode, false);
			break;
	}
}

/**
 * Report a store failure as an error `notice` frame and a session move as a
 * warning one (each with a stderr mirror) — issue #11493. Frames go straight
 * through the mode's `output` rather than `session.emitNotice`: dispose clears
 * the session's event listeners before it closes the store (agent-session.ts
 * `#doDispose`), so a failure latched during `close()` would have no subscriber
 * left to forward it and the client would see a nonzero exit with no notice at
 * all. `onFailure` records the failure for the mode's own teardown
 * attribution: a failure still latched at dispose is what makes
 * `session.dispose()` reject.
 */
export function registerRpcPersistenceSurface(
	session: Pick<AgentSession, "sessionManager">,
	output: (frame: object) => void,
	onFailure?: (error: Error) => void,
): () => void {
	const unsubscribeFailures = session.sessionManager.onPersistenceError(error => {
		onFailure?.(error);
		const message = formatPersistenceFailure(error);
		output({ type: "notice", level: "error", message, source: "session-persistence" });
		process.stderr.write(`${message}\n`);
	});
	const unsubscribeWaits = session.sessionManager.onWaitNotice(line => {
		const message = `session ${line}`;
		output({ type: "notice", level: "warning", message, source: "session-persistence" });
		process.stderr.write(`${message}\n`);
	});
	const unsubscribeNotices = session.sessionManager.onPersistenceNotice(notice => {
		const message = formatPersistenceNotice(notice);
		output({ type: "notice", level: "warning", message, source: "session-persistence" });
		process.stderr.write(`${message}\n`);
	});
	return () => {
		unsubscribeFailures();
		unsubscribeNotices();
		unsubscribeWaits();
	};
}

/** The prompt/tool portion of get_state, after its stored prompt has been applied. */
export async function readRpcPromptState(
	session: AgentSession,
): Promise<Required<Pick<RpcSessionState, "systemPrompt" | "dumpTools">>> {
	await session.applyPendingPrompt("stored prompt RPC get_state");
	return {
		systemPrompt: session.systemPrompt,
		dumpTools: session.agent.state.tools.map(tool => ({
			name: tool.name,
			description: tool.description,
			parameters: toolWireSchema(tool),
			examples: tool.examples,
		})),
	};
}

/** Startup options for {@link runRpcMode}. */
export interface RpcModeOptions {
	/** `--mode rpc-ui`: route tool UI (e.g. ask) over the protocol, independently of headless extensions. */
	setToolUIContext?: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** `--no-ui`: extensions run with `hasUI=false` and no UI frames; tool UI and host-issued login are unaffected. */
	headless?: boolean;
	subagentEventBus?: EventBus;
	input?: ReadableStream<Uint8Array>;
	/** Builds `live_start` sessions; defaults to the real {@link LiveSessionController}. */
	createLiveSession?: RpcLiveSessionFactory;
	/** Builds the native speech controller; tests may substitute the capture boundary. */
	createDictationController?: RpcDictationControllerFactory;
	/** The session's MCP manager, so `/mcp` builtins resolve and reconnect live servers. */
	mcpManager?: MCPManager;
}

/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(session: AgentSession, options: RpcModeOptions = {}): Promise<never> {
	const {
		setToolUIContext,
		headless = false,
		subagentEventBus,
		input = claimRpcInput(),
		createLiveSession,
		createDictationController,
	} = options;
	// Signal to RPC clients that the server is ready to accept commands
	// Suppress terminal notifications: they write \x07 (BEL) or OSC sequences directly to
	// process.stdout with no newline, which the reader merges with the next JSON line and
	// breaks JSON.parse. In RPC mode stdout is the JSON protocol channel — nothing else
	// may write there.
	process.env.PI_NOTIFICATIONS = "off";
	// The storage provider's warnings go to stderr for the same reason; the mode runs until the process ends.
	attachStorageUserWarnings(writeStorageWarningToStderr);

	const frameEncoder = new RpcFrameEncoder();
	// Bun on Windows writes a piped process.stdout with a blocking WriteFile on the
	// JS thread and never reports backpressure, so a client that stops reading
	// stdout froze the whole worker, stdin reader included. An fd write stream
	// writes from the threadpool and reports backpressure, letting the writer spool.
	const stdout = process.platform === "win32" ? fs.createWriteStream("", { fd: 1, autoClose: false }) : process.stdout;
	// The writer can fail before the bridge is constructed.
	let dictationBridge: RpcDictationBridge | undefined = undefined;
	const outputWriter = new RpcOutputWriter(stdout, failure => {
		logger.error("RPC output delivery failed", { error: String(failure) });
		dictationBridge?.dispose();
		// Through postmortem's cleanup, which gives back any session lease the dispose left (a subagent's). Stdout
		// failed, so nothing waits for it to drain.
		void session.dispose().finally(() => postmortem.exitAfterCleanup(1, { drainStdout: false }));
	});
	outputWriter.write(
		frameEncoder.encodeFrames({
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: MAX_RPC_FRAME_BYTES,
			maxReassembledFrameBytes: MAX_RPC_REASSEMBLED_BYTES,
			supportsBashExcludeFromContext: true,
		}),
	);
	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		outputWriter.write(frameEncoder.encodeFrames(obj));
		if (isRecord(obj) && obj.type === "response" && obj.command === "negotiate_protocol" && obj.success === true)
			frameEncoder.setProtocolVersion(2);
	};
	const emitRpcTitles = shouldEmitRpcTitles();

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string, code?: string): RpcResponse => {
		return { id, type: "response", command, success: false, error: message, ...(code ? { code } : {}) };
	};

	const extensionUserMessageTracker = new RpcExtensionUserMessageTracker();
	const wordPredictor = new RpcWordPredictor();
	const btw = new RpcBtwController(session, output);
	let withheldPreview: { sessionId: string; conflictId: string; token: string; preview: LeftPreview } | undefined;
	const holdWithheldPreview = (conflictId: string, preview: LeftPreview): RpcWithheldLeftPreview => {
		const token = crypto.randomUUID();
		withheldPreview = { sessionId: session.sessionId, conflictId, token, preview };
		return { fields: preview.fields, previewToken: token };
	};
	// A continuation abandoned while waiting leaves nothing to end the activity stretch: re-check settlement.
	const goalController = new RpcGoalController(session, () => void settleWatcher.check());
	// A scheduled or held goal turn will start a turn: every settle report treats it as busy,
	// and any report of "not settled" for that reason is later closed by `session_settled`.
	const goalTurnScheduled = watchedScheduledTurnProbe(
		() => goalController.continuationPending,
		() => settleWatcher,
	);
	const settleWatcher = new RpcSessionSettleWatcher(session, output, goalTurnScheduled);
	const promptResults = new RpcPromptResults(session, output, goalTurnScheduled, {
		costCapRefusal: () => session.costCapRefusal,
		// A follow-up an IRC wake parks off the queue is put back after the wake turn, which never read it.
		isQueued: message =>
			session.agent.peekSteeringQueue().includes(message) ||
			session.agent.peekFollowUpQueue().includes(message) ||
			session.heldQueuedMessages.has(message),
		sessionSettled: () => settleWatcher.isSettled(),
		settledWithoutRun: () => void settleWatcher.check(),
	});
	const sessionEvents = new RpcSessionEventForwarder(output);

	const pendingExtensionRequests = new RpcPendingExtensionRequests();
	const hostToolBridge = new RpcHostToolBridge(output);
	const hostUriBridge = new RpcHostUriBridge(output);
	// Live frames go straight to `output`, so `set_event_filter` (session events only) never drops them.
	// The start checks live in the bridge, so a `live_start` frame and a typed `/live on` both make them.
	const liveBridge = new RpcLiveBridge(session, output, {
		createSession: createLiveSession,
		startRefusal: () => {
			if (sessionDictationBridge.active) return "End dictation before starting live voice";
			if (sessionChangesInProgress > 0 || shutdownState.requested) return "Session is changing or shutting down";
			return undefined;
		},
	});
	let lastDictationError: { message: string } | undefined;
	const sessionDictationBridge = new RpcDictationBridge(
		session,
		frame => {
			output(frame);
			if (frame.type === "dictation_end" && frame.error) lastDictationError = { message: frame.error };
		},
		createDictationController,
	);
	dictationBridge = sessionDictationBridge;
	// A session change ends the voice input the old session started (a live call, dictation): a call that went on
	// would be capped by, and charged to, the session that replaces it, as the interactive mode's change ends it too.
	const stopVoiceForSessionChange = async (): Promise<void> => {
		// The bridge frees the call's slot even when its cleanup fails, so the change goes on.
		await liveBridge.stop().catch(cause => {
			logger.warn("Live voice failed to stop cleanly while changing sessions", { error: String(cause) });
		});
		const previousError = lastDictationError;
		try {
			await sessionDictationBridge.stop();
		} catch (cause) {
			// Only a reported transcription failure after cleanup may leave the change proceeding.
			if (
				sessionDictationBridge.active ||
				!lastDictationError ||
				lastDictationError === previousError ||
				!(cause instanceof Error) ||
				cause.message !== lastDictationError.message
			)
				throw cause;
			logger.warn("Dictation failed while changing sessions", { error: String(cause) });
		}
	};
	let sessionChangesInProgress = 0;
	const withSessionChange = async <T>(change: () => Promise<T>): Promise<T> => {
		sessionChangesInProgress++;
		// The whole change is one unit of settlement: every prompt_result it causes comes before session_settled.
		const releaseSettle = settleWatcher.hold();
		try {
			return await change();
		} finally {
			sessionChangesInProgress--;
			releaseSettle();
		}
	};
	const subagentRegistry = subagentEventBus ? new RpcSubagentRegistry(subagentEventBus, output) : undefined;
	/** Aborted when the RPC session shuts down: ends every `steer_subagent` waiting for a subagent's next turn. */
	const betweenTurnSteers = new AbortController();

	// Shutdown request flag (wrapped in object to allow mutation with const)
	const shutdownState = { requested: false };

	/**
	 * Extension UI context that uses the RPC protocol.
	 */
	class RpcExtensionUIContext implements ExtensionUIContext {
		readonly supportsEditor = true;
		/** Set by `set_ask_dialog`; hosts that never opt in keep the select/editor ask fallback. */
		askDialogEnabled = false;

		constructor(
			private pendingRequests: Map<string, PendingExtensionRequest>,
			private output: (obj: RpcResponse | RpcExtensionUIRequest | object) => void,
		) {}

		get askDialog(): ExtensionUIContext["askDialog"] {
			if (!this.askDialogEnabled) return undefined;
			return (questions, dialogOptions) =>
				requestRpcAskDialog(this.pendingRequests, this.output, questions, dialogOptions);
		}

		select(
			title: string,
			options: ExtensionUISelectItem[],
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcSelect(this.pendingRequests, this.output, title, options, dialogOptions);
		}

		confirm(title: string, message: string, dialogOptions?: ExtensionUIDialogOptions): Promise<boolean> {
			return requestRpcDialog(
				this.pendingRequests,
				this.output,
				dialogOptions,
				false,
				{ method: "confirm", title, message, timeout: dialogOptions?.timeout },
				response => {
					if ("cancelled" in response && response.cancelled) {
						if (response.timedOut) dialogOptions?.onTimeout?.();
						return false;
					}
					if ("confirmed" in response) return response.confirmed;
					return false;
				},
			);
		}

		input(
			title: string,
			placeholder?: string,
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcInput(this.pendingRequests, this.output, title, placeholder, dialogOptions);
		}

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		}

		rerenderMessage(): void {
			// No transcript is drawn in RPC mode
		}

		refreshTranscript(): void {
			// No transcript is drawn in RPC mode
		}

		getLinkClicksAvailable(): boolean {
			return false;
		}

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		}

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
		}

		setWorkingMessage(_message?: string): void {
			// Not supported in RPC mode
		}

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			// Only support string arrays in RPC mode - factory functions are ignored
			if (content === undefined || Array.isArray(content)) {
				this.output({
					type: "extension_ui_request",
					id: Snowflake.next() as string,
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
				} as RpcExtensionUIRequest);
			}
			// Component factories are not supported in RPC mode - would need TUI access
		}

		setFooter(_factory: unknown): void {
			// Custom footer not supported in RPC mode - requires TUI access
		}

		setHeader(_factory: unknown): void {
			// Custom header not supported in RPC mode - requires TUI access
		}

		setTitle(title: string): void {
			// Title updates are low-value noise for most RPC hosts; opt in via PI_RPC_EMIT_TITLE=1.
			if (!emitRpcTitles) return;
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		}

		async custom(): Promise<never> {
			// Custom UI not supported in RPC mode
			return undefined as never;
		}

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		}

		setEditorText(text: string): void {
			// Fire and forget - host can implement editor control
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "set_editor_text",
				text,
			} as RpcExtensionUIRequest);
		}

		getEditorText(): string {
			// Synchronous method can't wait for RPC response
			// Host should track editor state locally if needed
			return "";
		}

		async editor(
			title: string,
			prefill?: string,
			dialogOptions?: ExtensionUIDialogOptions,
			editorOptions?: { promptStyle?: boolean },
		): Promise<string | undefined> {
			return requestRpcEditor(this.pendingRequests, this.output, title, prefill, dialogOptions, editorOptions);
		}

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		}

		get theme(): Theme {
			return theme;
		}

		getAllThemes(): Promise<{ name: string; path: string | undefined }[]> {
			return Promise.resolve([]);
		}

		getTheme(_name: string): Promise<Theme | undefined> {
			return Promise.resolve(undefined);
		}

		setTheme(_theme: string | Theme): Promise<{ success: boolean; error?: string }> {
			// Theme switching not supported in RPC mode
			return Promise.resolve({ success: false, error: "Theme switching not supported in RPC mode" });
		}

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		}

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		}

		setEditorComponent(): void {
			// Custom editor components not supported in RPC mode
		}

		getEditorComponent() {
			return undefined;
		}
	}

	// Wire up UI context for tool execution (ask tool, etc.) and extensions.
	// A single shared instance routes all responses received on stdin to the
	// correct waiting promise regardless of which code path created the request.
	const rpcUiContext = new RpcExtensionUIContext(pendingExtensionRequests, output);
	setToolUIContext?.(rpcUiContext, true);
	const setAskDialog = (command: RpcCommand & { type: "set_ask_dialog" }): RpcResponse => {
		rpcUiContext.askDialogEnabled = command.enabled === true;
		return success(command.id, "set_ask_dialog", { enabled: rpcUiContext.askDialogEnabled });
	};
	const onPromptError = (id: string | undefined, command: string) => (promptError: Error) =>
		output(error(id, command, promptError.message, rpcBusyCode(promptError)));

	const getAvailableCommands = async () => buildAvailableSlashCommands(session);
	const reloadPluginState = async () => {
		const cwd = session.sessionManager.getCwd();
		const projectPath = await resolveActiveProjectRegistryPath(cwd);
		clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
		await session.refreshSkillsAndCommands();
		await emitAvailableCommandsUpdate();
	};
	const emitAvailableCommandsUpdate = async () => {
		output({ type: "available_commands_update", commands: await getAvailableCommands() });
	};
	// What a built-in reports to the client and the MCP manager `/mcp` works on, for a typed `prompt` and for an
	// extension's `sendUserInput` alike; defined before `initializeExtensions` because `session_start` handlers
	// can already send input.
	const slashCommandHost: SlashCommandHost = {
		mcpManager: options.mcpManager,
		// `/mcp reauth` writes config-file credentials; RPC mode wires no tools-changed
		// callback, so refresh the session binding once the reconnect recovers tools.
		reconnectMcpServer: options.mcpManager
			? async (mcpName, selected) => {
					const manager = options.mcpManager!;
					const state = await reconnectMcpManagerServer(manager, mcpName, selected);
					if (state) await session.refreshMCPTools(manager.getTools());
					return state;
				}
			: undefined,
		output: commandOutput => output({ type: "command_output", text: commandOutput }),
		refreshCommands: emitAvailableCommandsUpdate,
		reloadPlugins: reloadPluginState,
		notifyTitleChanged: async () => {
			output({ type: "session_info_update", title: session.sessionName, sessionId: session.sessionId });
		},
		notifyConfigChanged: async () => {
			// The configuration a client set: the requested model (`get_state.model` is the route serving it).
			output({
				type: "config_update",
				model: session.requestedModel ?? session.model,
				thinkingLevel: session.thinkingLevel,
			});
		},
		// `/live on|off|status` typed as a `prompt`, or sent through `sendUserInput`, drive this server's live call.
		live: liveBridge,
	};

	// Output all agent events as JSON; prompt results follow the frame that settled them. Installed
	// before the stdin reader and the extensions below: a command answered during startup would
	// otherwise lose every event it emits, to the client and to the three observers here; a
	// `session_start` handler can await a dialog only the client can answer, and the
	// `user_wait_start` bracket that dialog publishes is emitted once; and a turn a `session_start`
	// handler triggers streams to the client from its first event instead of appearing only once
	// startup returns.
	session.subscribe(event => {
		sessionEvents.forward(event);
		// Before the prompt-result and settle reports: a goal continuation decided at this
		// agent_end is scheduled (and reported as pending) before either reads settlement.
		goalController.observe(event);
		promptResults.observe(event);
		settleWatcher.observe(event);
	});

	// Discriminates a store failure from any other dispose rejection below.
	let persistenceFailure: Error | undefined;
	registerRpcPersistenceSurface(
		session,
		frame => output(frame),
		error => {
			persistenceFailure = error;
		},
	);

	/**
	 * Dispose the session, then end the process. A store failure still latched
	 * at dispose makes `dispose()` reject, and the `notice` frame it emits is
	 * queued on the asynchronous `outputWriter`: drain that writer before exiting
	 * or the client never learns the failure (review 3983906393). The durability
	 * loss is mirrored on stderr and the exit code is nonzero. An
	 * `OMP_SESSION_EXCLUSIVE=1` stop that left entries unsaved ends the same
	 * way, exit 1, its own stop line on stderr naming the reason. Either can
	 * come wrapped with the writes the disposal could not finish, and stderr
	 * then names every transcript that refused one. A dispose rejection that
	 * holds neither still surfaces to the caller.
	 */
	const disposeAndExit = async (): Promise<never> => {
		try {
			// The process ends regardless; report an unsaved side answer instead of skipping dispose.
			await btw.close().catch(btwError => {
				const message = toError(btwError).message;
				logger.error(message);
				output({ type: "notice", level: "error", message, source: "btw-history" });
			});
			// Close the realtime call (microphone, socket) before the session it delegates into.
			dictationBridge.dispose();
			await liveBridge.stop();
			await session.dispose();
		} catch (error) {
			// The latch holds the latest failure, which may not be the one the observer first heard.
			const latched = persistenceFailure && session.sessionManager.getPersistenceFailure();
			const report = disposalFailureReport(error, latched);
			if (!report) throw error;
			// The notice frame a store failure queued must reach the client before the
			// process ends (review 3983906393).
			await outputWriter.close();
			const mirror = report.map(line => `${line}\n`).join("");
			try {
				if (mirror && !process.stderr.write(mirror)) {
					const { promise, resolve } = Promise.withResolvers<void>();
					// A closed stream never emits `drain`; resolve on error/close too
					// so an undeliverable mirror cannot strand the exit.
					const settle = (): void => {
						process.stderr.off("drain", settle);
						process.stderr.off("error", settle);
						process.stderr.off("close", settle);
						resolve();
					};
					process.stderr.on("drain", settle);
					process.stderr.on("error", settle);
					process.stderr.on("close", settle);
					await promise;
				}
			} catch {
				// A mirror that cannot be written must not cost the exit code.
			}
			return postmortem.exitAfterCleanup(1);
		}
		// A failure that already reported and then recovered still leaves its notice
		// queued here, so the success path drains the same queue before it exits.
		await outputWriter.close();
		// Through postmortem's cleanup, which gives back any session lease the dispose left (a subagent's).
		return postmortem.exitAfterCleanup(0);
	};

	// A signal (SIGINT, SIGTERM, SIGHUP) ends the process through postmortem, which runs this before it exits
	// 130, 143 or 129: dispose the session as the stdin-EOF path, print mode and interactive mode do, so
	// `session_shutdown` runs and the session manager closes, which releases a SQL store's lease after its last
	// publish. Registered here, before this mode emits `session_start` and reconciles goals, so a signal there disposes
	// the session too. Earlier in startup (while extensions load) no mode teardown exists yet; the store that holds the
	// lease gives it back itself, after every other cleanup callback has settled (postmortem's `afterOthers`).
	postmortem.register("rpc-mode-session", async reason => {
		subagentRegistry?.dispose();
		dictationBridge.dispose();
		await liveBridge.stop().catch(() => undefined);
		await btw.close().catch(() => undefined);
		await session.dispose({ reason, mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS });
	});

	const inputGate = new RpcUserInputGate();
	type OrderedUserInput = Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" | "abort_and_prompt" }>;
	type OrderedInputOutcome = "local" | "cancelled" | "admitted" | "builtin-agent";
	const dispatchOrderedUserInput = (
		command: OrderedUserInput,
		ticket: RpcPromptTicket | undefined,
	): Promise<OrderedInputOutcome> =>
		inputGate.enqueue(async () => {
			const sessionId = session.sessionId;
			const isCurrent = () =>
				inputGate.isCurrent(command) && !shutdownState.requested && session.sessionId === sessionId;
			if (!isCurrent()) return "cancelled";
			let text = command.message;
			let images = command.images;
			const runner = session.extensionRunner;
			if (runner?.hasHandlers("input")) {
				const result = await runner.emitInput(text, images, "rpc");
				if (!isCurrent()) return "cancelled";
				if (result.handled) return "local";
				if (result.text !== undefined) text = result.text;
				if (result.images !== undefined) images = result.images;
			}
			if (!isCurrent()) return "cancelled";
			if (!text.trim() && !images?.length) return "local";
			// An RPC client's prompt, steer or follow-up is input from outside the session.
			if (command.type === "steer") {
				await session.steer(text, images, { origin: "outside" });
				return "admitted";
			}
			if (command.type === "follow_up") {
				await session.followUp(text, images, { origin: "outside" });
				return "admitted";
			}
			if (command.type === "prompt") {
				if (!ticket) return "cancelled";
				const skillResult = await dispatchRpcSkillPrompt({
					ticket,
					session,
					message: text,
					streamingBehavior: command.streamingBehavior,
					results: promptResults,
					onError: onPromptError(command.id, "prompt"),
					extensionUserMessageTracker,
					images,
					isCurrent,
				});
				if (skillResult === "cancelled") return "cancelled";
				if (skillResult) return "admitted";
				const builtinAbort = new AbortController();
				builtinCommandAborts.add(builtinAbort);
				let backgroundedBuiltin = false;
				// A builtin can change the session: its outcome, and the prompt_result it leads to,
				// come before session_settled. Released before a returned prompt is dispatched.
				const releaseSettle = settleWatcher.hold();
				try {
					const builtinResult = await executeAcpBuiltinSlashCommand(text, {
						session,
						sessionManager: session.sessionManager,
						settings: session.settings,
						cwd: session.sessionManager.getCwd(),
						...slashCommandHost,
						// An RPC client's command: input from outside the session.
						origin: "outside",
						signal: builtinAbort.signal,
						// A `/compact` or `/handoff` also ends when the client goes: closing stdin cancels it before it
						// commits, and refuses one that reaches its turn afterwards before it touches the session.
						maintenanceInitiator: "rpc-slash",
						maintenanceSignal: AbortSignal.any([builtinAbort.signal, rpcInputClosed.signal]),
						runCommandInBackground: task => {
							backgroundedBuiltin = true;
							shutdownCoordinator.track(task().finally(() => builtinCommandAborts.delete(builtinAbort)));
						},
					});
					if (!backgroundedBuiltin) builtinCommandAborts.delete(builtinAbort);
					if (!isCurrent()) return "cancelled";
					if (builtinResult !== false) {
						if (!("prompt" in builtinResult)) {
							if (builtinResult.agentInvoked === true && ticket) {
								void session.waitForIdle().then(
									() => promptResults.settle(ticket),
									(idleError: unknown) =>
										promptResults.fail(
											ticket,
											idleError instanceof Error ? idleError.message : String(idleError),
										),
								);
								return "builtin-agent";
							}
							return "local";
						}
						text = builtinResult.prompt;
					}
				} finally {
					releaseSettle();
				}
			}
			if (!isCurrent() || !ticket) return "cancelled";
			await watchAndReportPromptResult({
				ticket,
				startPrompt: onPromptAdmitted =>
					session.prompt(text, {
						images,
						...(command.type === "prompt" ? { streamingBehavior: command.streamingBehavior } : {}),
						onPromptAdmitted,
						origin: "outside",
						throwOnDrop: true,
						onPromptQueued: queued => promptResults.queued(ticket, queued),
					}),
				results: promptResults,
				onError: onPromptError(command.id, command.type),
				extensionUserMessageTracker,
			});
			return "admitted";
		});
	// Abort controllers for builtin commands whose work outlives the prompt
	// response (e.g. the `/mcp reauth` browser wait, dispatched through
	// `runCommandInBackground`). Host abort and disconnect must tear those
	// down, or a tracked task parks the shutdown drain for up to five minutes
	// and can persist credentials after the client asked to abort.
	const builtinCommandAborts = new Set<AbortController>();
	const abortBuiltinCommands = (reason: string): void => {
		for (const controller of builtinCommandAborts) controller.abort(reason);
		builtinCommandAborts.clear();
	};

	// Aborted as soon as stdin ends, while startup still runs too: the client is gone. Every `compact` and `handoff`
	// the client sent, direct or slash, takes its maintenance record with this signal, so closing stdin cancels a pass
	// that runs or waits before it commits, and one that comes to its turn afterwards is refused before it touches the
	// session. Ordinary frames are not affected: they still run, in order, before the process exits.
	const rpcInputClosed = new AbortController();
	const directPasses = new RpcDirectPasses(() => session.agent.holdQueuedDelivery());

	/**
	 * A direct `compact` or `handoff` in its serial place, with `run` as its session call. Refusals that need no record
	 * come first and touch nothing: stdin closed, or an abort read after the frame stopped it while it waited (both
	 * `cancelled`), then the frame's own `refuse` (`refused` with its reason). Then the frame takes the session's
	 * maintenance record, which an abort read after the frame or stdin closing cancels. `cancelled` when the record
	 * was cancelled and settled so; any other failure, one that lands as it is cancelled included, is thrown.
	 *
	 * The closed-client refusal comes before {@link RpcDirectPasses.begin}, which a restore frame read after this
	 * one makes take a queued-delivery hold: a pass that reaches its turn after the disconnect sweep would take a
	 * hold nothing ends.
	 *
	 * `committed`, given the run's result, says whether the run committed a transition (a handoff that appended its
	 * entry) and where a failure after that goes: the pass's own cleanup that then fails is that transition's failure
	 * after its commit, recorded there, not the command's error.
	 */
	const runDirectPass = async <T>(
		command: RpcCommand,
		kind: ManualPassKind,
		run: (pass: ManualPass) => Promise<T>,
		refuse?: () => string | undefined,
		committed?: (result: T) => ((error: unknown) => void) | undefined,
	): Promise<{ status: "cancelled" } | { status: "refused"; reason: string } | { status: "ran"; result: T }> => {
		if (rpcInputClosed.signal.aborted) return { status: "cancelled" };
		const stop = directPasses.begin(command);
		let pass: ManualPass | undefined;
		let recordAfterCommit: ((error: unknown) => void) | undefined;
		try {
			if (stop.aborted) return { status: "cancelled" };
			const reason = refuse?.();
			if (reason !== undefined) return { status: "refused", reason };
			pass = session.beginManualPass(kind, "rpc", {
				signal: AbortSignal.any([stop, rpcInputClosed.signal]),
				releaseOwner: "record",
			});
			const result = await run(pass);
			recordAfterCommit = committed?.(result);
			return { status: "ran", result };
		} catch (err) {
			if (pass?.signal.aborted) {
				pass.abandonIfUnclaimed();
				if ((await pass.settled) === "cancelled") return { status: "cancelled" };
			}
			throw err;
		} finally {
			try {
				pass?.abandonIfUnclaimed();
			} catch (error) {
				if (!recordAfterCommit) throw error;
				recordAfterCommit(error);
			} finally {
				directPasses.end(stop);
			}
		}
	};

	// Handle a single command
	const handleCommandImpl = async (command: RpcCommand): Promise<RpcResponse> => {
		const id = command.id;

		switch (command.type) {
			case "negotiate_protocol": {
				if (command.protocolVersion !== 2)
					return error(id, "negotiate_protocol", `Unsupported RPC protocol version: ${command.protocolVersion}`);
				return success(id, "negotiate_protocol", { protocolVersion: 2 });
			}

			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				// Taken before any dispatch so a builtin that schedules a turn (e.g. `/retry`)
				// cannot start its run ahead of the prompt's event-stream position.
				const ticket = promptResults.begin(id);
				try {
					// Ack after admission, including hooks and skill image preparation, so a
					// queue edit sent after this response finds the message.
					const outcome = await dispatchOrderedUserInput(command, ticket);
					if (outcome === "local") {
						promptResults.discard(ticket);
						return success(id, "prompt", { agentInvoked: false });
					}
					if (outcome === "builtin-agent") return success(id, "prompt", { agentInvoked: true });
					if (outcome === "cancelled") promptResults.dropped(ticket);
					return success(id, "prompt");
				} catch (promptSetupError) {
					promptResults.discard(ticket);
					throw promptSetupError;
				}
			}

			case "steer":
			case "follow_up": {
				await dispatchOrderedUserInput(command, undefined);
				return success(id, command.type);
			}

			case "remove_queued_message": {
				if (typeof command.message !== "string") {
					return error(id, "remove_queued_message", "message must be a string");
				}
				if (command.queue !== "steering" && command.queue !== "followUp") {
					return error(id, "remove_queued_message", 'queue must be "steering" or "followUp"');
				}
				return fitRemoveQueuedMessageResponse(
					id,
					promptResults.withdraw(() => session.takeQueuedMessage(command.message, command.queue)),
					frameEncoder.maxResponseBytes,
				);
			}

			case "promote_queued_message": {
				if (typeof command.message !== "string") {
					return error(id, "promote_queued_message", "message must be a string");
				}
				return success(id, "promote_queued_message", { promoted: session.promoteQueuedMessage(command.message) });
			}

			case "abort": {
				goalController.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				return success(id, "abort");
			}

			case "abort_and_restore_queue": {
				// Mirrors the TUI Esc restore: withdraw queued user input (including input the run
				// dequeued but never recorded) before aborting, so neither the aborted turn nor
				// abort()'s stranded-queue drain can run it. A pass this frame stopped as it was read
				// has had the queue held since then (RpcDirectPasses), so nothing delivered it meanwhile;
				// the hold ends here, once the queue is this frame's.
				try {
					const restored = promptResults.withdraw(() => session.clearQueue({ forInterrupt: true }));
					goalController.stopForHostAbort();
					abortBuiltinCommands("RPC command aborted by host");
					await session.abort({ reason: USER_INTERRUPT_LABEL });
					return fitAbortAndRestoreQueueResponse(id, restored, frameEncoder.maxResponseBytes);
				} finally {
					directPasses.releaseFor(command);
				}
			}

			case "abort_and_prompt": {
				goalController.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				const ticket = promptResults.begin(id);
				void dispatchOrderedUserInput(command, ticket).then(
					outcome => {
						if (outcome === "cancelled") promptResults.dropped(ticket);
						else if (outcome === "local") promptResults.completeLocal(ticket);
					},
					(cause: unknown) => {
						// Already acknowledged: owe the late same-id error and a failed prompt_result.
						const promptError = cause instanceof Error ? cause : new Error(String(cause));
						onPromptError(id, "abort_and_prompt")(promptError);
						promptResults.fail(ticket, promptError.message, rpcBusyCode(promptError));
					},
				);
				return success(id, "abort_and_prompt");
			}

			case "new_session":
			case "switch_session":
			case "branch":
			case "fork": {
				// Fast refusal before the goal controller voids a waiting continuation;
				// fork() repeats the check after each of its own awaits.
				if (command.type === "fork" && session.isBusyForSnapshot) {
					return error(id, "fork", new SessionBusyError("fork the session").message, "session_busy");
				}
				const requestedModel =
					command.type === "switch_session" ? await resolveRequestedRpcModel(session, command) : undefined;
				// Validation first: a refused change must not cancel the running side question.
				await stopVoiceForSessionChange();
				await btw.close();
				await goalController.beginSessionChange();
				let result: RpcSessionChangeResult | undefined;
				const failuresAfterCommit = new FailuresAfterCommit();
				// Branch and fork switch files in-process without detaching a run (fork requires idle).
				const endChange = () =>
					goalController.endSessionChange({
						detachedRun: command.type !== "branch" && command.type !== "fork" && result?.data.cancelled !== true,
					});
				try {
					result = await handleRpcSessionChange(
						session,
						command,
						subagentRegistry,
						requestedModel,
						failuresAfterCommit,
					);
				} catch (err) {
					await endChange();
					// Respond only once this change's reattach (and any queued ahead of it) has run.
					await goalController.settled();
					// fork() refuses when work started while its transition awaited.
					if (err instanceof SessionBusyError) return error(id, command.type, err.message, "session_busy");
					throw err;
				}
				const step = rpcHostSteps(
					failuresAfterCommit,
					result.data.cancelled ? undefined : rpcTransitionReport(session, command.type),
				);
				await step(endChange);
				// Respond only once this change's reattach (and any queued ahead of it) has run.
				await step(() => goalController.settled());
				if (!result.data.cancelled) {
					await step(() => inputGate.commitSessionChange(command));
					// `branch` leaves a live run streaming to its normal yield; new/switch detach it.
					if (command.type !== "branch" && command.type !== "fork") await step(() => promptResults.abortOpen());
					// The detached run publishes no terminal agent_end to settle on.
					void settleWatcher.check();
					await step(emitAvailableCommandsUpdate);
				}
				return success(id, result.type, withFailuresAfterCommit(result.data, failuresAfterCommit));
			}

			case "navigate_tree": {
				if (typeof command.entryId !== "string") return error(id, "navigate_tree", "entryId must be a string");
				// Validation first: a refused navigation must not cancel the running side question or touch the goal.
				if (!session.sessionManager.getEntry(command.entryId)) {
					return error(id, "navigate_tree", `Entry ${command.entryId} not found`, "entry_not_found");
				}
				// As `fork`: a run would keep writing into the branch the leaf just left.
				if (session.isBusyForSnapshot) {
					const busy = new SessionBusyError("navigate the session tree");
					return error(id, "navigate_tree", busy.message, "session_busy");
				}
				// Held from the first await to the response, as a session change holds it.
				const releaseSettle = settleWatcher.hold();
				try {
					await btw.close();
					// A goal continuation waiting to start is held until the navigation ends, then resumes (same session).
					await goalController.beginSessionChange();
					let result: NavigateTreeResult;
					const failuresAfterCommit = new FailuresAfterCommit();
					try {
						result = await session.navigateTree(command.entryId, {
							summarize: command.summarize === true,
							customInstructions:
								typeof command.customInstructions === "string" ? command.customInstructions : undefined,
							// Only to detect a re-answer, which moves nothing yet: refused below, since it needs a
							// picker here.
							allowAskReopen: true,
							// Rechecked after the summary: work may have started while it ran.
							requireIdle: true,
							// An RPC client's request: input from outside the session.
							origin: "outside",
							failuresAfterCommit,
							// The response below names a Bash result an aborted navigation lost.
							reportsLostBashResult: true,
						});
					} catch (err) {
						await goalController.endSessionChange();
						// Respond only once a resumed continuation is scheduled.
						await goalController.settled();
						if (err instanceof SessionBusyError) return error(id, "navigate_tree", err.message, "session_busy");
						throw err;
					}
					// A re-answer moves nothing yet, and a cancelled navigation moved nothing.
					const step = rpcHostSteps(
						failuresAfterCommit,
						result.cancelled || result.reopenAsk ? undefined : rpcTransitionReport(session, "navigate_tree"),
					);
					await step(() => goalController.endSessionChange());
					// Respond only once a resumed continuation is scheduled.
					await step(() => goalController.settled());
					if (result.reopenAsk) {
						return error(
							id,
							"navigate_tree",
							"Re-answering an ask is not available over RPC; select another entry",
							"ask_reanswer_unsupported",
						);
					}
					return success(
						id,
						"navigate_tree",
						withFailuresAfterCommit(
							{
								cancelled: result.cancelled,
								aborted: result.aborted,
								editorText: result.editorText,
								lostBashResult: result.lostBashResult,
							},
							failuresAfterCommit,
						),
					);
				} finally {
					releaseSettle();
				}
			}

			case "abort_branch_summary": {
				session.abortBranchSummary();
				return success(id, "abort_branch_summary");
			}

			case "set_label": {
				if (typeof command.entryId !== "string") return error(id, "set_label", "entryId must be a string");
				if (command.label !== undefined && typeof command.label !== "string") {
					return error(id, "set_label", "label must be a string");
				}
				session.sessionManager.appendLabelChange(command.entryId, command.label);
				return success(id, "set_label");
			}

			case "open_session": {
				const requestedModel = await resolveRequestedRpcModel(session, command);
				await stopVoiceForSessionChange();
				const fileBeforeOpen = session.sessionFile;
				await btw.close();
				await goalController.beginSessionChange();
				let result: RpcOpenSessionResult | undefined;
				const failuresAfterCommit = new FailuresAfterCommit();
				// Opening the session that is already open leaves a live run going (see below).
				const endChange = () =>
					goalController.endSessionChange({ detachedRun: session.sessionFile !== fileBeforeOpen });
				try {
					result = await openRpcSession(
						session,
						command.sessionDir,
						subagentRegistry,
						requestedModel,
						failuresAfterCommit,
					);
				} catch (err) {
					await endChange();
					// Respond only once this change's reattach (and any queued ahead of it) has run.
					await goalController.settled();
					throw err;
				}
				// Opening the session that is already open switches nothing and leaves a live run
				// going. Any real open (switch or new) changes the file, even when an aliased path
				// reopens a transcript with the same id.
				const opened = !result.cancelled && session.sessionFile !== fileBeforeOpen;
				const step = rpcHostSteps(
					failuresAfterCommit,
					opened ? rpcTransitionReport(session, result.resumed ? "switch_session" : "new_session") : undefined,
				);
				await step(endChange);
				// Respond only once this change's reattach (and any queued ahead of it) has run.
				await step(() => goalController.settled());
				if (!result.cancelled) {
					await step(() => inputGate.commitSessionChange(command));
					if (opened) await step(() => promptResults.abortOpen());
					void settleWatcher.check();
					await step(emitAvailableCommandsUpdate);
				}
				return success(id, "open_session", withFailuresAfterCommit(result, failuresAfterCommit));
			}

			// =================================================================
			// State
			// =================================================================

			case "get_state": {
				// A goal exit triggered by the last turn restores tools asynchronously; report after it.
				await goalController.settled();
				const promptState = await readRpcPromptState(session);
				const queuedMessages = session.getQueuedMessages();
				const state: RpcSessionState = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					isStreaming: session.isStreaming,
					isCompacting: session.isCompacting,
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					interruptMode: session.interruptMode,
					sessionFile: session.sessionFile,
					sessionId: session.sessionId,
					sessionName: session.sessionName,
					autoCompactionEnabled: session.autoCompactionEnabled,
					queuedMessageCount: session.queuedMessageCount,
					hasPendingAsyncWork: session.hasPendingAsyncWork(),
					// A scheduled goal continuation will start a turn: not settled. A "not settled"
					// answer opens a stretch that `session_settled` closes.
					isSettled: settleWatcher.isSettled(),
					queuedMessages: {
						steering: [...queuedMessages.steering],
						followUp: [...queuedMessages.followUp],
						liveSteered: queuedMessages.liveSteered,
					},
					todoPhases: session.getTodoPhases(),
					fastModeEnabled: session.isFastModeEnabled(),
					tokensPerSecond: calculateTokensPerSecond(session.messages, session.isStreaming),
					fastModeActive: session.isFastModeActive(),
					slowModeSupported: session.isSlowModeSupported(),
					slowModeEnabled: session.isSlowModeEnabled(),
					slowModeScope: session.getSlowModeScope(),
					usageLimit: session.getUsageLimitState(),
					messageCount: session.messages.length,
					...promptState,
					contextUsage: session.getContextUsage(),
					goal: session.getGoalModeState() ?? null,
				};
				return success(id, "get_state", state);
			}

			case "set_fast_mode": {
				const supported = session.setFastMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_fast_mode", "Fast mode is unavailable for the current model.");
				}
				return success(id, "set_fast_mode", {
					enabled: session.isFastModeEnabled(),
					active: session.isFastModeActive(),
				});
			}

			case "set_slow_mode": {
				// A truthy non-boolean must not flip a persisted global setting.
				if (typeof command.enabled !== "boolean") {
					return error(id, "set_slow_mode", "set_slow_mode requires boolean enabled");
				}
				const supported = session.setSlowMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_slow_mode", "Slow mode is unavailable for the current model.");
				}
				return success(id, "set_slow_mode", { enabled: session.isSlowModeEnabled() });
			}

			case "goal": {
				try {
					return success(id, "goal", await goalController.handle(command));
				} catch (goalError) {
					return error(id, "goal", goalError instanceof Error ? goalError.message : String(goalError));
				}
			}

			case "set_ask_dialog":
				return setAskDialog(command);

			case "get_available_commands": {
				return success(id, "get_available_commands", { commands: await getAvailableCommands() });
			}

			case "list_withheld_entries":
				await session.sessionManager.takeInForeignWrites();
				return success(id, command.type, { entries: session.sessionManager.listWithheldEntries() });

			case "preview_withheld_left": {
				withheldPreview = undefined;
				if (typeof command.conflictId !== "string" || !command.conflictId) {
					return error(id, command.type, "A conflict id is required.");
				}
				const result = await session.sessionManager.previewWithheldLeft(command.conflictId);
				return success(
					id,
					command.type,
					result.ok ? { ok: true, preview: holdWithheldPreview(command.conflictId, result.preview) } : result,
				);
			}

			case "resolve_withheld_entry": {
				const held = withheldPreview;
				withheldPreview = undefined;
				const { conflictId, choice } = command;
				if (typeof conflictId !== "string" || !conflictId || !isRecord(choice)) {
					return error(id, command.type, "A conflict id and a resolution choice are required.");
				}
				let resolution: ResolveWithheldChoice;
				switch (choice.kind) {
					case "keep":
					case "retire":
						resolution = { kind: choice.kind };
						break;
					case "replace":
						if (typeof choice.text !== "string") return error(id, command.type, "Replacement text is required.");
						resolution = { kind: "replace", text: choice.text };
						break;
					case "take-left":
						if (
							held?.sessionId !== session.sessionId ||
							held.conflictId !== conflictId ||
							held.token !== choice.previewToken
						) {
							return error(id, command.type, "Preview the current left version before choosing take-left.");
						}
						resolution = { kind: "take-left", preview: held.preview };
						break;
					default:
						return error(id, command.type, "Choose keep, retire, replace, or take-left.");
				}
				const outcome = await session.sessionManager.resolveWithheldEntry(conflictId, resolution);
				return success(
					id,
					command.type,
					!outcome.ok && outcome.reason === "preview-changed"
						? { ...outcome, preview: holdWithheldPreview(conflictId, outcome.preview) }
						: outcome,
				);
			}

			case "get_entries": {
				// The listing holds every entry: those before the newest compaction's cut are read first.
				if (session.sessionManager.isHistoryLoaded?.() === false) await session.sessionManager.loadHistory();
				try {
					return success(
						id,
						"get_entries",
						selectRpcEntries(
							session.sessionManager.getEntries(),
							session.sessionManager.getLeafId(),
							command.since,
						),
					);
				} catch (err) {
					return error(id, "get_entries", err instanceof Error ? err.message : String(err), "unknown_since");
				}
			}

			case "get_tree": {
				// The tree holds every entry: those before the newest compaction's cut are read first.
				if (session.sessionManager.isHistoryLoaded?.() === false) await session.sessionManager.loadHistory();
				return success(id, "get_tree", {
					tree: session.sessionManager.getTree(),
					leafId: session.sessionManager.getLeafId(),
				});
			}

			case "set_todos": {
				session.commitTodoPhases(command.phases);
				const phases = session.getTodoPhases();
				return success(id, "set_todos", { todoPhases: phases });
			}

			case "set_host_tools": {
				const tools = normalizeHostToolDefinitions(command.tools);
				const rpcTools = hostToolBridge.setTools(tools);
				await session.refreshRpcHostTools(rpcTools);
				return success(id, "set_host_tools", { toolNames: tools.map(tool => tool.name) });
			}

			case "live_start":
			case "live_connect": {
				const sdpOffer = command.type === "live_connect" ? command.sdpOffer : undefined;
				// The frame is untyped input: without an offer, live_connect would open the host microphone.
				if (command.type === "live_connect" && (typeof sdpOffer !== "string" || !sdpOffer.trim())) {
					return error(id, command.type, "live_connect requires a non-empty sdpOffer");
				}
				try {
					return success(
						id,
						command.type,
						await liveBridge.start({ voice: command.voice, instructions: command.instructions, sdpOffer }),
					);
				} catch (err) {
					return error(id, command.type, err instanceof Error ? err.message : String(err));
				}
			}

			case "live_stop": {
				await liveBridge.stop();
				return success(id, "live_stop");
			}

			case "live_mute": {
				try {
					return success(id, "live_mute", liveBridge.setMuted(command.muted));
				} catch (err) {
					return error(id, "live_mute", err instanceof Error ? err.message : String(err));
				}
			}

			case "dictation_start": {
				if (liveBridge.active) return error(id, "dictation_start", "End live voice before starting dictation");
				if (sessionChangesInProgress > 0 || shutdownState.requested)
					return error(id, "dictation_start", "Session is changing or shutting down");
				if (!cfgSttEnabled.get(session.settings))
					return error(id, "dictation_start", "Speech-to-text is disabled. Enable it in settings: stt.enabled");
				await dictationBridge.start(command.captureId);
				return success(id, "dictation_start");
			}

			case "dictation_stop": {
				return success(id, "dictation_stop", await dictationBridge.stop());
			}

			case "set_host_uri_schemes": {
				try {
					const schemes = hostUriBridge.setSchemes(command.schemes);
					return success(id, "set_host_uri_schemes", { schemes });
				} catch (err) {
					return error(id, "set_host_uri_schemes", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_subagent_subscription": {
				if (!subagentRegistry) {
					return error(id, "set_subagent_subscription", "Subagent event bus is unavailable");
				}
				if (!isSubagentSubscriptionLevel(command.level)) {
					return error(
						id,
						"set_subagent_subscription",
						`Invalid subagent subscription level: ${String(command.level)}`,
					);
				}
				subagentRegistry.setSubscriptionLevel(command.level);
				return success(id, "set_subagent_subscription", { level: subagentRegistry.getSubscriptionLevel() });
			}

			case "set_event_filter": {
				const events = command.events;
				if (
					events !== null &&
					(!Array.isArray(events) || !events.every(event => typeof event === "string" && event.length > 0))
				) {
					return error(id, "set_event_filter", "events must be null or an array of non-empty event type strings");
				}
				const messageUpdates = command.messageUpdates === undefined ? "full" : command.messageUpdates;
				if (messageUpdates !== "full" && messageUpdates !== "delta") {
					return error(id, "set_event_filter", 'messageUpdates must be "full" or "delta"');
				}
				return success(id, "set_event_filter", {
					events: sessionEvents.setFilter(events, messageUpdates),
					messageUpdates,
				});
			}

			case "get_subagents": {
				if (!subagentRegistry) {
					return error(id, "get_subagents", "Subagent event bus is unavailable");
				}
				return success(id, "get_subagents", { subagents: subagentRegistry.getSubagents() });
			}

			case "get_subagent_messages": {
				if (!subagentRegistry) {
					return error(id, "get_subagent_messages", "Subagent event bus is unavailable");
				}
				try {
					if (command.fromByte !== undefined && !Number.isFinite(command.fromByte)) {
						return error(id, "get_subagent_messages", "fromByte must be a finite number");
					}
					const sessionFile = subagentRegistry.resolveSessionFile(command);
					const transcript = await readRpcSubagentTranscript(
						sessionFile,
						command.fromByte,
						session.sessionManager.getStorage(),
						command.projectionRevision,
					);
					return success(id, "get_subagent_messages", transcript);
				} catch (err) {
					return error(id, "get_subagent_messages", err instanceof Error ? err.message : String(err));
				}
			}

			case "cancel_subagent": {
				if (!subagentRegistry) {
					return error(id, "cancel_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, "cancel_subagent", "`subagentId` must be a non-empty string.");
				}
				try {
					const cancelled = await handleRpcCancelSubagent(subagentRegistry, command.subagentId);
					return success(id, "cancel_subagent", { cancelled });
				} catch (err) {
					return error(id, "cancel_subagent", err instanceof Error ? err.message : String(err));
				}
			}

			case "steer_subagent": {
				if (!subagentRegistry) {
					return error(id, "steer_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, "steer_subagent", "`subagentId` must be a non-empty string.");
				}
				if (typeof command.message !== "string" || !command.message.trim()) {
					return error(id, "steer_subagent", "`message` is required for steer_subagent.");
				}
				const failure = await handleRpcSteerSubagent(
					subagentRegistry,
					command.subagentId,
					command.message,
					betweenTurnSteers.signal,
				);
				return failure ? error(id, "steer_subagent", failure) : success(id, "steer_subagent");
			}

			// =================================================================
			// Model
			// =================================================================

			case "set_model": {
				const model = await findRpcModel(session, command.provider, command.modelId);
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model);
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel();
				if (!result) {
					return success(id, "cycle_model", null);
				}
				return success(id, "cycle_model", result);
			}

			case "get_available_models": {
				await session.modelRegistry.awaitBackgroundRefresh();
				const models = session.getAvailableModels();
				return success(id, "get_available_models", { models });
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				// Pi-compatible discovery: the selectable levels for the live model,
				// including `off` (which `set_thinking_level` accepts but the
				// effort-only helper excludes). OMP-only `auto`/`inherit` are
				// intentionally omitted — that selector stays an OMP dialect.
				return success(id, "get_available_thinking_levels", {
					levels: [ThinkingLevel.Off, ...session.getAvailableThinkingLevels()],
				});
			}

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_follow_up_mode");
			}

			case "set_interrupt_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_interrupt_mode");
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				// An abort read after this frame stops the pass at once (RpcDirectPasses); a frame behind it still waits.
				const outcome = await runDirectPass(command, "compact", pass =>
					session.compact(command.customInstructions, { origin: "outside", pass }),
				);
				if (outcome.status === "ran") return success(id, "compact", outcome.result);
				return error(id, "compact", outcome.status === "cancelled" ? "Compaction cancelled" : outcome.reason);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Cache warming
			// =================================================================

			case "set_cache_warming": {
				if (!CACHE_WARMING_MODES.includes(command.mode)) {
					return error(id, "set_cache_warming", `Invalid cache warming mode: ${String(command.mode)}`);
				}
				const mode = session.setCacheWarmingMode(command.mode);
				return success(id, "set_cache_warming", { mode });
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				// Reject rather than coerce: a falsy non-boolean such as `null` would silently share the output.
				if (command.excludeFromContext !== undefined && typeof command.excludeFromContext !== "boolean") {
					return error(id, "bash", "excludeFromContext must be a boolean");
				}
				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
				});
				return success(id, "bash", result);
			}

			case "abort_bash": {
				// A client reads this answer as "the command stopped", so it comes once the runs have ended.
				if (!(await session.stopBash())) {
					return error(
						id,
						"abort_bash",
						`The shell command had not stopped ${ABORT_STOP_WAIT_MS / 1000} seconds after the cancel: its stop is not confirmed`,
						"stop_unconfirmed",
					);
				}
				return success(id, "abort_bash");
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				// The stats count every entry: those before the newest compaction's cut are read first.
				if (session.sessionManager.isHistoryLoaded?.() === false) await session.sessionManager.loadHistory();
				const stats = session.getSessionStats();
				return success(id, "get_session_stats", stats);
			}

			case "get_session_lease": {
				const { sessionIds } = command;
				if (!Array.isArray(sessionIds) || !sessionIds.every(sessionId => typeof sessionId === "string")) {
					return error(id, "get_session_lease", "sessionIds must be an array of strings");
				}
				try {
					assertSessionsOnDisk(session.sessionManager.getStorage(), "get_session_lease", NO_SESSION_LEASE_REASON);
				} catch (err) {
					if (!(err instanceof SessionStorageUnsupportedError)) throw err;
					return error(id, "get_session_lease", err.message);
				}
				return success(id, "get_session_lease", probeSessionLeases(sessionIds));
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "get_branch_messages": {
				// The branch's user messages reach back before the newest compaction's cut: those entries are read first.
				if (session.sessionManager.isHistoryLoaded?.() === false) await session.sessionManager.loadHistory();
				const messages = session.getUserMessagesForBranching();
				return success(id, "get_branch_messages", { messages });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				const applied = await session.setSessionName(name, "user");
				if (!applied) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				return success(id, "set_session_name");
			}

			case "handoff": {
				// An abort read after this frame stops the pass at once (RpcDirectPasses); a frame behind it still waits.
				// Resetting the agent mid-stream lets the live turn keep emitting into a session that handoff has
				// already torn down: refused while a prompt is in flight (mirrors the TUI /handoff guard), before the
				// handoff takes the session, but after the checks that answer a frame the client withdrew or left.
				const failuresAfterCommit = new FailuresAfterCommit();
				const outcome = await runDirectPass(
					command,
					"handoff",
					pass => session.handoff(command.customInstructions, { origin: "outside", pass, failuresAfterCommit }),
					() => (session.isStreaming ? "Cannot hand off while a response is in progress" : undefined),
					// A handoff that returned a result appended its entry: it committed.
					result =>
						result
							? failure =>
									recordRpcStepFailure(failuresAfterCommit, rpcTransitionReport(session, "handoff"), failure)
							: undefined,
				);
				if (outcome.status === "cancelled") return error(id, "handoff", "Handoff cancelled");
				if (outcome.status === "refused") return error(id, "handoff", outcome.reason);
				return success(
					id,
					"handoff",
					outcome.result
						? withFailuresAfterCommit({ savedPath: outcome.result.savedPath }, failuresAfterCommit)
						: null,
				);
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_messages": {
				return success(id, "get_messages", { messages: session.messages });
			}

			case "get_messages_page": {
				if (session.isStreaming || session.isCompacting)
					return error(id, "get_messages_page", RPC_MESSAGES_PAGE_BUSY_ERROR, "session_busy");
				const messages = session.messages;
				try {
					return success(
						id,
						"get_messages_page",
						pageRpcMessages(
							messages,
							{
								sessionId: session.sessionId,
								leafId: session.sessionManager.getLeafId(),
								messageCount: messages.length,
							},
							{ cursor: command.cursor, limit: command.limit },
						),
					);
				} catch (pageError) {
					return error(
						id,
						"get_messages_page",
						pageError instanceof Error ? pageError.message : String(pageError),
						pageError instanceof RpcMessagesPageError ? pageError.code : undefined,
					);
				}
			}

			// =================================================================
			// Login
			// =================================================================

			case "get_login_providers": {
				const providers = getOAuthProviders().map(provider => ({
					id: provider.id,
					name: provider.name,
					available: provider.available,
					authenticated:
						session.modelRegistry.authStorage.keys.source(provider.storeCredentialsAs ?? provider.id) !==
						undefined,
				}));
				return success(id, "get_login_providers", { providers });
			}

			case "login": {
				const knownProvider = getOAuthProviders().find(p => p.id === command.providerId);
				if (!knownProvider) {
					return error(id, "login", `Unknown OAuth provider: ${command.providerId}`);
				}
				const uiCtx = new RpcExtensionUIContext(pendingExtensionRequests, output);
				// Track whether onAuth has fired. Providers that require interactive
				// input before a browser URL cannot be satisfied headlessly; after
				// onAuth, prompt input is the pasted OAuth code/redirect URL path.
				let authEmitted = false;
				try {
					await session.modelRegistry.authStorage.oauth.login(command.providerId, {
						onAuth: info => {
							authEmitted = true;
							output({
								type: "extension_ui_request",
								id: Snowflake.next() as string,
								method: "open_url",
								url: info.url,
								launchUrl: info.launchUrl,
								instructions: info.instructions,
							} as RpcExtensionUIRequest);
						},
						onProgress: message => {
							uiCtx.notify(message, "info");
						},
						onPrompt: async prompt => {
							if (prompt.secret) {
								throw new Error(
									`Provider '${command.providerId}' requires secret input, ` +
										"which is not supported in RPC mode. Use the terminal UI to log in.",
								);
							}
							if (!authEmitted) {
								// onPrompt called before any auth URL — provider requires
								// interactive input that cannot be satisfied headlessly.
								return Promise.reject(
									new Error(
										`Provider '${command.providerId}' requires interactive prompts ` +
											"which are not supported in RPC mode. Use the terminal UI to log in.",
									),
								);
							}
							return (await uiCtx.input(prompt.message, prompt.placeholder, { timeout: 600_000 })) ?? "";
						},
					});
					// Provider-scoped online refresh so the just-persisted credential
					// re-runs discovery instead of reusing a fresh authoritative cache
					// row (#5780).
					await session.modelRegistry.refreshProvider(
						knownProvider.storeCredentialsAs ?? knownProvider.id,
						"online",
					);
					await session.refreshScopedModels();
					return success(id, "login", { providerId: command.providerId });
				} catch (err: unknown) {
					return error(id, "login", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_logout_accounts": {
				// An absent provider would list every provider's credentials.
				if (typeof command.providerId !== "string") {
					return error(id, "get_logout_accounts", "providerId must be a string");
				}
				const accounts = await listLogoutAccounts(
					session.modelRegistry.authStorage,
					command.providerId,
					session.sessionId,
				);
				return success(id, "get_logout_accounts", { accounts });
			}

			case "logout": {
				if (typeof command.providerId !== "string" || !Number.isInteger(command.credentialId)) {
					return error(id, "logout", "providerId must be a string and credentialId an integer");
				}
				const { removed, remainingSource } = await logoutCredential(
					session,
					command.providerId,
					command.credentialId,
				);
				if (!removed) {
					return error(id, "logout", `Credential ${command.credentialId} is not stored for ${command.providerId}`);
				}
				return success(id, "logout", { remainingSource });
			}

			// =================================================================
			// Side questions (/btw)
			// =================================================================

			case "btw": {
				const record = await btw.ask(command.question, command.recordId);
				return success(id, "btw", { record });
			}

			case "btw_cancel":
				return success(id, "btw_cancel", { cancelled: btw.cancel(command.recordId) });

			case "get_btw_history":
				return success(id, "get_btw_history", { records: await btw.history() });

			// =================================================================
			// Word prediction
			// =================================================================

			case "predict_word": {
				if (!isTextCursor(command.text, command.cursor)) {
					return error(id, "predict_word", INVALID_TEXT_CURSOR_ERROR);
				}
				try {
					const method = cfgSpellingAutocomplete.get(session.settings);
					const suffix = await wordPredictor.predict(method, command.text, command.cursor);
					return success(id, "predict_word", { suffix });
				} catch (err: unknown) {
					return error(id, "predict_word", err instanceof Error ? err.message : String(err));
				}
			}

			case "predict_word_feedback": {
				if (!isTextCursor(command.text, command.cursor)) {
					return error(id, "predict_word_feedback", INVALID_TEXT_CURSOR_ERROR);
				}
				if (typeof command.suggestion !== "string" || typeof command.accepted !== "boolean") {
					return error(id, "predict_word_feedback", "suggestion must be a string and accepted a boolean");
				}
				const method = cfgSpellingAutocomplete.get(session.settings);
				if (method !== "off") {
					const query = wordQueryAt(command.text, command.cursor);
					if (query) {
						textPredictionBackend(method).feedback(
							query.before,
							query.prefix,
							command.suggestion,
							command.accepted,
						);
					}
				}
				return success(id, "predict_word_feedback");
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	const runCommand = (command: RpcCommand): Promise<RpcResponse> => {
		if (!Object.hasOwn(SESSION_CHANGE_TYPES, command.type)) return handleCommandImpl(command);
		return withSessionChange(() => handleCommandImpl(command));
	};

	const handleCommand = async (command: RpcCommand): Promise<RpcResponse> => {
		if (waitsForStartup(command)) {
			await startupSettled.promise;
			// The set is the test, not the promise: `startupSettled` stays resolved for the life of the
			// process, so reading it here would withdraw every later `new_session`, `switch_session`,
			// `fork` and `navigate_tree` too. The set holds exactly the frames read while startup ran,
			// including one that reached this point only afterwards because another held serial frame
			// was ahead of it. `inputGate.accept` numbered this frame when it was read, so an `abort`
			// read while it waited is numbered after it and `isCurrent` is false here: the host
			// withdrew the frame before it ran. Read only for those frames, never generally: a general
			// read would also withdraw frames that arrived before a session change that succeeded
			// outside startup, which is a protocol change this does not make.
			if (
				framesReadDuringStartup.has(command) &&
				ABORT_WITHDRAWN_HELD_TYPES.has(command.type) &&
				!inputGate.isCurrent(command)
			) {
				return success(command.id, command.type, { cancelled: true });
			}
		}
		return runCommand(command);
	};

	// Deferred shutdown (pi.shutdown() from an extension) must not kill the
	// process while a background-dispatched bash still owes the client its
	// response frame. The coordinator drains tracked tasks before exiting and
	// re-checks the request as each task settles.
	const shutdownCoordinator = new RpcShutdownCoordinator({
		isShutdownRequested: () => shutdownState.requested,
		// A steer waiting for a subagent's next turn would hold the drain for as
		// long as the subagent's job runs: end it, taking its message back.
		onShutdownRequested: () => betweenTurnSteers.abort(),
		performShutdown: async () => {
			// Route through the idempotent session.dispose() so the browser
			// reaper (releaseTabsForOwner) and other bounded teardown run before
			// the process exits. dispose() also emits `session_shutdown`, so we
			// must NOT emit it separately here or the event fires twice. Skipping
			// dispose left OMP-owned Chromium alive after RPC shutdown (#5643).
			await disposeAndExit();
		},
	});

	const dispatchFrameDeps: RpcInputFrameDeps = {
		handleCommand,
		output,
		errorResponse: error,
		trackBackgroundTask: task => shutdownCoordinator.track(task),
		pendingExtensionRequests,
		onHostToolResult: frame => hostToolBridge.handleResult(frame),
		onHostToolUpdate: frame => hostToolBridge.handleUpdate(frame),
		onHostUriResult: frame => hostUriBridge.handleResult(frame),
	};

	let startupComplete = false;
	// Settles with `startupComplete`: `handleCommand` holds every frame that starts a turn, changes the
	// session or changes goal state on it. Declared before the dispatcher below, whose `acceptInput`
	// reads it, and before the reader, which dispatches into `handleCommand`.
	const startupSettled = Promise.withResolvers<void>();
	// The frames read while startup ran, which is exactly what `handleCommand`'s abort withdrawal
	// covers. Weak: a frame is a one-shot object and nothing here may keep it alive.
	const framesReadDuringStartup = new WeakSet<object>();

	// Side-channel frames dispatch immediately, ordinary commands serialize through inputDispatcher, and bash
	// remains background-dispatched so abort_bash can overtake it.
	const inputDispatcher = new RpcInputDispatcher({
		deps: dispatchFrameDeps,
		afterSerialCommand: () => shutdownCoordinator.checkShutdownRequested(),
		acceptInput: command => {
			inputGate.accept(command);
			directPasses.accept(command, startupComplete);
			// `isRecord` because a frame is untrusted input: a primitive one cannot key a weak
			// collection, and `handleCommandImpl` answers it as an unknown command anyway.
			if (startupComplete || !isRecord(command)) return;
			framesReadDuringStartup.add(command);
		},
	});

	// Read stdin from now on: `session_start` may be waiting on a dialog only the client can answer. Every frame
	// dispatches as it arrives, startup included, so a command sent before startup finishes is answered while it
	// still runs. readRpcInputFrames reads line-by-line so a single malformed line is reported as an error frame
	// and the loop keeps running instead of throwing out of the reader and killing the whole process
	// (issue #5194).
	// A transport error during startup must not be an unhandled rejection; the final await below still throws it.
	// Input ending, while startup still runs too, means the client is gone: its compactions and handoffs are cancelled
	// at once (`rpcInputClosed`), and while startup runs no client is left to answer a dialog it awaits: reject them.
	const inputRead = readRpcInputFrames(
		input,
		parsed => inputDispatcher.dispatch(parsed),
		message => output(error(undefined, "parse", message)),
	);
	const onInputEnded = (): void => {
		rpcInputClosed.abort("RPC client disconnected");
		if (!startupComplete) pendingExtensionRequests.rejectAll("RPC client disconnected during startup");
	};
	inputRead.then(onInputEnded, onInputEnded);

	// Set up extensions with RPC-based UI context
	await initializeExtensions(session, {
		mode: "rpc",
		// Extension-initiated session changes get the same goal quiesce/reattach as the commands below.
		wrapSessionChange: <T extends { cancelled: boolean }>(
			change: () => Promise<T>,
			{ detachesRun }: { detachesRun: boolean },
		): Promise<T> =>
			withSessionChange(async () => {
				await stopVoiceForSessionChange();
				await btw.close();
				await goalController.beginSessionChange();
				let result: T | undefined;
				try {
					result = await change();
					return result;
				} finally {
					// Reattaches only if the session actually changed, then re-checks settlement.
					// A change that throws may already have detached the run: count it as detached.
					await goalController.endSessionChange({ detachedRun: detachesRun && result?.cancelled !== true });
					// A reconcile this change queued behind a running one can outlast every handler's hold:
					// hold settlement until it has run. Never awaited here, since an extension hook inside
					// that running reconcile may be what started this change.
					const releaseTail = settleWatcher.hold();
					void goalController.settled().then(releaseTail, releaseTail);
					if (result && !result.cancelled) {
						// As for the host's new/switch commands: a detached run never yields, so
						// close the prompts it was answering. Branch and navigation leave a live
						// run streaming to its normal yield.
						if (detachesRun) promptResults.abortOpen();
						void settleWatcher.check();
					}
				}
			}),
		reportSendError: (action, err) => {
			output(error(undefined, action, err.message));
		},
		reportRuntimeError: err => {
			output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
		},
		onShutdown: () => {
			shutdownState.requested = true;
			dictationBridge.dispose();
		},
		trackAgentInvokingMessage: task => {
			extensionUserMessageTracker.trackAgentMessageTask(task);
		},
		// Headless hosts get the extension runner's no-op UI: hasUI=false, dialogs resolve to defaults.
		uiContext: headless ? undefined : rpcUiContext,
		slashCommandHost,
		// Return once the startup handlers ran, without waiting for a turn one of them triggered:
		// startup then ends while that turn still streams, so the frames `handleCommand` holds for
		// startup run during that turn, as they would during any other, instead of after it.
		drainSends: false,
	});

	await goalController.reconcile();
	await goalController.settled();
	session.subscribeCommandMetadataChanged(() => {
		void emitAvailableCommandsUpdate();
	});
	await emitAvailableCommandsUpdate();
	// Startup is over: a client disconnect from here on is handled by the teardown below, not by
	// rejecting the dialogs startup was awaiting. Frames `handleCommand` held on startup run from here.
	startupComplete = true;
	startupSettled.resolve();

	try {
		await inputRead;

		// stdin closed — RPC client is gone. Fail pending side-channel requests
		// first so active/queued commands can settle, then drain accepted work.
		// Its compactions and handoffs, direct or slash, were cancelled when stdin
		// ended (`rpcInputClosed`): the drain waits for no pass, and none commits.
		pendingExtensionRequests.rejectAll("RPC client disconnected before extension UI response completed");
		hostToolBridge.close("RPC client disconnected before host tool execution completed");
		hostUriBridge.clear("RPC client disconnected before host URI request completed");
		dictationBridge.dispose();
		// Steers waiting for a subagent's next turn end now, taking their messages
		// back, instead of holding the drains below for as long as a subagent's job
		// runs. The roster stays live through the drains: commands the client sent
		// before closing stdin still run against it.
		betweenTurnSteers.abort();
		await liveBridge.stop();
		await inputDispatcher.drain();
	} finally {
		// Only now: a restore frame the client sent before closing stdin runs in the drain above, and its hold is
		// what keeps a turn in that drain from sending the input it is taking back. A hold whose frame never ran
		// ends here, so the session keeps its queued input instead of holding it for a client that is gone. In a
		// `finally`, since a transport error on the read or a failure in the teardown above must not strand a hold
		// on a session that goes on living (an in-process host) or into its disposal.
		directPasses.releaseHolds();
	}
	// A backgrounded builtin (e.g. a /mcp reauth browser wait) must not park
	// the drain: tear it down now that the client is gone. A backgrounded
	// /compact or /handoff already ended with stdin.
	abortBuiltinCommands("RPC client disconnected");
	await shutdownCoordinator.drain();
	subagentRegistry?.dispose();
	// Dispose the main session before exiting so the browser reaper and other
	// bounded teardown run on the stdin-EOF path too (#5643). Idempotent: a
	// prior pi.shutdown() through the coordinator makes this await settle
	// immediately. Returned rather than awaited: `runRpcMode` is typed
	// `Promise<never>`, and only returning the `Promise<never>` keeps this end
	// point unreachable for the compiler.
	return disposeAndExit();
}
