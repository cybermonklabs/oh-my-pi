/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */
import { type AgentMessage, isProviderRefusalMessage, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { copyCompactionSummaryEntry } from "./compaction-summary-entry";
import {
	isUserInterruptAbort,
	isCustomMessageContent,
	type BashExecutionMessage,
	type PythonExecutionMessage,
	type CustomMessage,
	type HookMessage,
	isUserInvokedSkillPrompt,
	isUserTurnInitiator,
} from "@oh-my-pi/pi-tui/chat/messages";
export {
	SKILL_PROMPT_MESSAGE_TYPE,
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
	DEFAULT_CUSTOM_MESSAGE_TYPE,
	LIVE_DELEGATION_MESSAGE_TYPE,
	type CustomMessageContent,
	type CustomMessagePayload,
	type NormalizedCustomMessagePayload,
	type BackgroundTanDispatchDetails,
	type SkillPromptDetails,
	SILENT_ABORT_MARKER,
	isSilentAbort,
	USER_INTERRUPT_LABEL,
	isUserInterruptAbort,
	shouldRenderAbortReason,
	GENERIC_ABORT_SENTINEL,
	isReasonlessAbort,
	resolveAbortLabel,
	isCustomMessageContent,
	normalizeCustomMessagePayload,
	type BashExecutionMessage,
	type PythonExecutionMessage,
	type CustomMessage,
	type HookMessage,
	type FileMentionMessage,
	isUserInvokedSkillPrompt,
	isUserTurnInitiator,
} from "@oh-my-pi/pi-tui/chat/messages";
import {
	invalidateMessageCache,
	registerMessageCacheInvalidator,
} from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { convertMessageToLlm, wrapFileMention } from "@oh-my-pi/pi-agent-core/compaction/messages";
import { INPUT_THINKING_OWNER, type InputThinkingOwner } from "@oh-my-pi/pi-agent-core/types";
import type {
	AssistantMessage,
	ImageContent,
	Message,
	TextContent,
	Tool,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import {
	copyLeftOutTurns,
	copyPerCallContextMessage,
	copyReplyLeftOut,
	getLeftOutTurns,
	isPerCallContextMessage,
	isReplyLeftOut,
	kLeftOutTurns,
	type LeftOutTurn,
	type LeftOutTurnsCarrier,
	markReplyLeftOut,
	type ReplyLeftOutCarrier,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import {
	ContainerPath,
	isRecord,
	jsonDeepEquals,
	logger,
	type NestedWalk,
	prompt,
	runNested,
} from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import { isEvalStateContext } from "../eval/state";
import userInterjectionTemplate from "../prompts/steering/user-interjection.md" with { type: "text" };
import { cleanTinyMessage, formatTitleConversationContext, type TitleConversationTurn } from "../tiny/message-preproc";
import { stripXdUrlPrefix } from "@oh-my-pi/pi-tui/tools/xd-url";
import { isColdMessage } from "./cold-message";

export {
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "@oh-my-pi/pi-agent-core/compaction/messages";
export { isEmptyErrorTurn } from "@oh-my-pi/pi-ai/providers/transform-messages";

import { formatOutputNotice } from "@oh-my-pi/pi-tui/tools/output-meta";
import { titleTextFromSkillPrompt } from "@oh-my-pi/pi-tui/chat/skill-title-input";

/** Custom message type of the plan mode instructions. */
export const PLAN_MODE_CONTEXT_MESSAGE_TYPE = "plan-mode-context";
/** Custom message type of the goal mode instructions. */
export const GOAL_MODE_CONTEXT_MESSAGE_TYPE = "goal-mode-context";

export function inputThinkingOwner(message: AgentMessage | Message): object | undefined {
	return (message as InputThinkingOwner)[INPUT_THINKING_OWNER];
}

export function ensureInputThinkingOwner(message: AgentMessage): object {
	const input = message as AgentMessage & InputThinkingOwner;
	if (!input[INPUT_THINKING_OWNER]) {
		input[INPUT_THINKING_OWNER] = {};
		// An earlier context preview may have cached an unmarked conversion or steer wrapper.
		if (convertCache.has(message) || steeringWrapperCache.has(message)) invalidateMessageCache(message);
	}
	return input[INPUT_THINKING_OWNER];
}

/**
 * Logs provider-error turns so their actual cause is available outside the
 * session transcript. No-op for non-error stop reasons.
 */
export function logProviderTurnError(msg: AssistantMessage): void {
	if (msg.stopReason !== "error") return;
	logger.warn("agent turn ended with provider error", {
		provider: msg.provider,
		model: msg.model,
		errorMessage: msg.errorMessage,
		errorStatus: msg.errorStatus,
		errorId: msg.errorId,
	});
}

const EPHEMERAL_REPLY_MAX_BYTES = 4096;
const REPLAN_TITLE_CONTEXT_TURN_LIMIT = 6;
/** Max chars kept from each anchored user request in the replan title context. */
const REPLAN_TITLE_ANCHOR_CHARS = 400;
/** Chars of recent conversation the title-drift judge reads; see {@link buildTitleDriftTurns}. */
const TITLE_DRIFT_CONTEXT_CHARS = 3000;
/** Max chars kept from one turn, so one long reply cannot fill the drift window alone. */
const TITLE_DRIFT_TURN_CHARS = 1000;

/**
 * Removes replay-bound provider state before reparenting an assistant message
 * under a different user turn.
 */
export function sanitizeAssistantForReparentedHistory(message: AssistantMessage): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	for (const block of message.content) {
		if (block.type === "redactedThinking" || block.type === "anthropicServerTool") continue;
		if (block.type === "thinking") {
			// Signatures are replay-bound and go; summary and narration state are provenance and stay.
			content.push({
				type: "thinking",
				thinking: block.thinking,
				...(block.summary !== undefined && { summary: block.summary }),
				...(block.narration && { narration: true }),
			});
			continue;
		}
		content.push(block);
	}
	return { ...message, content, providerPayload: undefined };
}

/**
 * Collapses degenerate repeated lines and bounds an ephemeral side-channel
 * reply to `maxBytes` (4 KiB unless the caller reads replies in full).
 */
export function dedupeEphemeralReply(text: string, maxBytes = EPHEMERAL_REPLY_MAX_BYTES): string {
	if (!text) return text;
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		let j = i + 1;
		while (j < lines.length && lines[j] === lines[i]) j++;
		const runLen = j - i;
		if (runLen > 3) {
			out.push(lines[i], `[…${runLen}×]`);
		} else {
			for (let k = 0; k < runLen; k++) out.push(lines[i]);
		}
		i = j;
	}
	const result = out.join("\n");
	if (Buffer.byteLength(result, "utf8") <= maxBytes) return result;
	const bytes = Buffer.from(result, "utf8");
	const suffix = "\n[…truncated]";
	// Cut on a UTF-8 character boundary: back off continuation bytes (10xxxxxx)
	// so a multi-byte character straddling the budget is dropped whole.
	let cut = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
	while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
	return bytes.toString("utf8", 0, cut) + suffix;
}

/**
 * Builds the recent user/assistant context supplied to title regeneration.
 * The session's opening request and the latest user request always lead the
 * context: in a long tool loop the recent window is all assistant notes, and
 * follow-ups ("fix all") rarely restate the goal, so without them title models
 * name the current micro-step (a file or symbol) instead of the session goal.
 */
export function buildReplanTitleContext(messages: readonly AgentMessage[]): string {
	const recent: TitleConversationTurn[] = [];
	let i = messages.length - 1;
	for (; i >= 0 && recent.length < REPLAN_TITLE_CONTEXT_TURN_LIMIT; i--) {
		const message = messages[i];
		if (!message) continue;
		const turn = titleConversationTurnFromMessage(message);
		if (turn) recent.push(turn);
	}
	recent.reverse();
	// Earlier user turns outside the window, oldest first.
	const earlierUsers: TitleConversationTurn[] = [];
	for (let j = 0; j <= i; j++) {
		const message = messages[j];
		const turn = message && titleConversationTurnFromMessage(message);
		if (turn?.role === "user") earlierUsers.push(turn);
	}
	const anchors: TitleConversationTurn[] = [];
	const opening = earlierUsers[0];
	if (opening) anchors.push(opening);
	const latest = earlierUsers.at(-1);
	if (latest && latest !== opening && !recent.some(turn => turn.role === "user")) anchors.push(latest);
	// Bound anchors so a long pasted request cannot crowd the recent turns out
	// of the shared truncation budget.
	const bounded = anchors.map(turn => ({ ...turn, text: turn.text?.slice(0, REPLAN_TITLE_ANCHOR_CHARS) }));
	return formatTitleConversationContext([...bounded, ...recent]);
}

/**
 * Title text of a message the operator wrote: a typed prompt, or a `/skill:`
 * invocation as its chip (never the expanded skill body). `undefined` for
 * agent-attributed and non-user messages, which automatic titles never name.
 */
export function operatorTitleText(message: AgentMessage): string | undefined {
	if (message.role === "custom") return titleTextFromSkillPrompt(message);
	if (message.role !== "user" || message.attribution !== "user") return undefined;
	return textFromContent(message.content) || undefined;
}

/** One turn of the recent conversation the title-drift judge compares with the session title. */
export type TitleDriftTurn = { role: "user" | "assistant"; text: string };

/**
 * The latest conversation, oldest first, that the title-drift judge compares
 * with the session title: operator prompts and assistant reply text (never
 * thinking), newest turns kept until {@link TITLE_DRIFT_CONTEXT_CHARS}. The
 * latest operator prompt leads when the window holds none, since the notes of a
 * long tool loop rarely say what was asked; it displaces the oldest turns it
 * would push past the window.
 */
export function buildTitleDriftTurns(messages: readonly AgentMessage[]): TitleDriftTurn[] {
	const turns: TitleDriftTurn[] = [];
	let chars = 0;
	let i = messages.length - 1;
	for (; i >= 0; i--) {
		const turn = titleDriftTurn(messages[i]);
		if (!turn) continue;
		if (turns.length > 0 && chars + turn.text.length > TITLE_DRIFT_CONTEXT_CHARS) break;
		turns.push(turn);
		chars += turn.text.length;
	}
	turns.reverse();
	if (turns.some(turn => turn.role === "user")) return turns;
	for (; i >= 0; i--) {
		const anchor = titleDriftTurn(messages[i]);
		if (anchor?.role !== "user") continue;
		let start = 0;
		while (start < turns.length - 1 && chars + anchor.text.length > TITLE_DRIFT_CONTEXT_CHARS) {
			chars -= turns[start++]!.text.length;
		}
		return [anchor, ...turns.slice(start)];
	}
	return turns;
}

function titleDriftTurn(message: AgentMessage | undefined): TitleDriftTurn | undefined {
	if (!message) return undefined;
	let role: TitleDriftTurn["role"];
	let raw: string | undefined;
	if (message.role === "assistant") {
		if (message.stopReason === "aborted" || message.stopReason === "error") return undefined;
		role = "assistant";
		raw = textFromContent(message.content);
	} else {
		role = "user";
		raw = operatorTitleText(message);
	}
	const text = raw ? cleanTinyMessage(raw).slice(0, TITLE_DRIFT_TURN_CHARS) : "";
	return text ? { role, text } : undefined;
}

/**
 * Words of thinking plus reply text a settled assistant message contributes to
 * {@link buildReplanTitleContext}. Deferred auto-titling accumulates these and
 * retitles once the assistant has said enough to reveal the task; aborted and
 * errored turns count zero.
 */
export function titleContextWordCount(message: AssistantMessage): number {
	if (message.stopReason === "aborted" || message.stopReason === "error") return 0;
	const text = `${thinkingFromContent(message.content)} ${textFromContent(message.content)}`;
	return text.match(/\S+/g)?.length ?? 0;
}

/**
 * Compares session messages by provider-replay semantics, ignoring runtime-only
 * fields that do not change a restored request. Both the normal form and the
 * comparison keep their own stack, so a message as deep as a transcript line
 * holds (a tool call's arguments are any JSON) compares.
 */
export function didSessionMessagesChange(previousMessages: AgentMessage[], nextMessages: AgentMessage[]): boolean {
	if (previousMessages.length !== nextMessages.length) return true;
	return previousMessages.some(
		(message, i) =>
			!jsonDeepEquals(
				normalizeSessionMessageForProviderReplay(message),
				normalizeSessionMessageForProviderReplay(nextMessages[i]),
			),
	);
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
		const text = block.text.trim();
		if (text) parts.push(text);
	}
	return parts.join("\n\n");
}

function thinkingFromContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block) || block.type !== "thinking" || typeof block.thinking !== "string") continue;
		const thinking = block.thinking.trim();
		if (thinking) parts.push(thinking);
	}
	return parts.join("\n\n");
}

function titleConversationTurnFromMessage(message: AgentMessage): TitleConversationTurn | undefined {
	if (message.role === "custom") {
		const text = titleTextFromSkillPrompt(message);
		if (!text) return undefined;
		return { role: "user", text };
	}
	if (message.role !== "user" && message.role !== "assistant") return undefined;
	const text = textFromContent(message.content);
	const thinking = message.role === "assistant" ? thinkingFromContent(message.content) : undefined;
	if (!text && !thinking) return undefined;
	return { role: message.role, ...(text ? { text } : {}), ...(thinking ? { thinking } : {}) };
}

/** `value` as plain data: each object a plain object of its own enumerable string keys, each array an array. */
function normalizeProviderReplayValue(value: unknown): unknown {
	return value && typeof value === "object" ? runNested(normalizedReplayNode(value, new ContainerPath())) : value;
}

/** {@link normalizeProviderReplayValue} of `value`, an object `path` is inside of; each child object is a nested step. */
function* normalizedReplayNode(value: object, path: ContainerPath): NestedWalk {
	path.enter(value);
	if (Array.isArray(value)) {
		const items: unknown[] = [];
		for (const item of value) {
			items.push(item && typeof item === "object" ? yield normalizedReplayNode(item, path) : item);
		}
		path.leave(value);
		return items;
	}
	const entries: Array<[string, unknown]> = [];
	for (const [key, entryValue] of Object.entries(value)) {
		entries.push([
			key,
			entryValue && typeof entryValue === "object" ? yield normalizedReplayNode(entryValue, path) : entryValue,
		]);
	}
	path.leave(value);
	return Object.fromEntries(entries);
}

function normalizeSessionMessageForProviderReplay(message: AgentMessage): unknown {
	switch (message.role) {
		case "user":
		case "developer":
			return {
				role: message.role,
				content: normalizeProviderReplayValue(message.content),
				providerPayload: message.providerPayload,
			};
		case "assistant": {
			const isResponsesFamilyMessage =
				message.api === "openai-responses" || message.api === "openai-codex-responses";
			return {
				role: message.role,
				content:
					isResponsesFamilyMessage && Array.isArray(message.content)
						? message.content.flatMap(block => {
								if (block.type === "thinking") {
									return [];
								}
								if (block.type === "toolCall") {
									return [
										{
											type: block.type,
											id: block.id,
											name: block.name,
											arguments: block.arguments,
										},
									];
								}
								if (block.type === "text") {
									return [{ type: block.type, text: block.text, textSignature: block.textSignature }];
								}
								return [normalizeProviderReplayValue(block)];
							})
						: normalizeProviderReplayValue(message.content),
				api: message.api,
				provider: message.provider,
				model: message.model,
				stopReason: message.stopReason,
				errorMessage: message.errorMessage,
				providerPayload: isResponsesFamilyMessage ? undefined : message.providerPayload,
			};
		}
		case "toolResult":
			return {
				role: message.role,
				toolName: message.toolName,
				toolCallId: message.toolCallId,
				isError: message.isError,
				content: normalizeProviderReplayValue(message.content),
			};
		case "bashExecution":
			return {
				role: message.role,
				command: message.command,
				output: message.output,
				exitCode: message.exitCode,
				cancelled: message.cancelled,
				...(message.stopUnconfirmed ? { stopUnconfirmed: true } : {}),
				images: message.images ? normalizeProviderReplayValue(message.images) : undefined,
				meta: message.meta
					? {
							truncation: normalizeProviderReplayValue(message.meta.truncation),
							artifactError: message.meta.artifactError,
							limits: normalizeProviderReplayValue(message.meta.limits),
							diagnostics: message.meta.diagnostics
								? normalizeProviderReplayValue({
										summary: message.meta.diagnostics.summary,
										messages: message.meta.diagnostics.messages,
									})
								: undefined,
						}
					: undefined,
				excludeFromContext: message.excludeFromContext,
			};
		case "pythonExecution":
			return {
				role: message.role,
				code: message.code,
				output: message.output,
				exitCode: message.exitCode,
				cancelled: message.cancelled,
				meta: message.meta
					? {
							truncation: normalizeProviderReplayValue(message.meta.truncation),
							artifactError: message.meta.artifactError,
							limits: normalizeProviderReplayValue(message.meta.limits),
							diagnostics: message.meta.diagnostics
								? normalizeProviderReplayValue({
										summary: message.meta.diagnostics.summary,
										messages: message.meta.diagnostics.messages,
									})
								: undefined,
						}
					: undefined,
				excludeFromContext: message.excludeFromContext,
			};
		case "custom":
		case "hookMessage":
			return {
				role: message.role,
				customType: message.customType,
				content: normalizeProviderReplayValue(message.content),
			};
		case "branchSummary":
			return { role: message.role, summary: message.summary };
		case "compactionSummary":
			return {
				role: message.role,
				summary: message.summary,
				providerPayload: message.providerPayload,
			};
		case "fileMention":
			return {
				role: message.role,
				files: message.files.map(file => ({
					path: file.path,
					content: file.content,
					image: file.image,
				})),
			};
		default:
			return normalizeProviderReplayValue(message);
	}
}

export const SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE = "system-prompt-change";
export const ADDITIONAL_TOOLS_MESSAGE_TYPE = "additional-tools";

/** Persisted `additional-tools` custom message details. `tools` holds declarations in append order. */
export interface AdditionalToolsDetails {
	modelKey?: string;
	epoch?: string;
	tools: Tool[];
}

/** Custom message type for hidden interrupted-thinking continuity context. */
export const INTERRUPTED_THINKING_MESSAGE_TYPE = "interrupted-thinking";

/** Custom message type for the transient checkpoint-active reminder. */
export const CHECKPOINT_ACTIVE_REMINDER_TYPE = "checkpoint-active-reminder";

/** Custom message type carrying a completed rewind's report into model context. */
export const REWIND_REPORT_MESSAGE_TYPE = "rewind-report";

/** Metadata persisted with a hidden interrupted-thinking continuity message. */
export interface InterruptedThinkingDetails {
	interruptedAt: number;
	provider: AssistantMessage["provider"];
	model: string;
	blockCount: number;
}

/** Pure helper result for persisting interrupted thinking outside the assistant turn. */
export interface DemotedInterruptedThinking {
	reasoning: string;
	strippedContent: AssistantMessage["content"];
	blockCount: number;
}

/**
 * Demote a trailing run of *incomplete* interrupted-thinking from an assistant
 * message — reasoning that was still streaming when the user aborted.
 *
 * A block joins the run only when it is a non-empty `thinking` block with no
 * `thinkingSignature`. A signed/complete thinking block (Anthropic signature,
 * OpenAI reasoning item id) is safely replayable, so it ends the run and stays
 * in place — as do `redactedThinking` encrypted blobs, text, tool calls,
 * empty-thinking blocks, and trailing empty text placeholders.
 */
export function demoteInterruptedThinking(
	message: Pick<AssistantMessage, "content">,
): DemotedInterruptedThinking | undefined {
	const content = message.content;
	let scanEnd = content.length;
	while (scanEnd > 0) {
		const block = content[scanEnd - 1]!;
		if (block.type !== "text" || block.text.trim().length > 0) {
			break;
		}
		scanEnd--;
	}

	let runStart = scanEnd;
	while (runStart > 0) {
		const block = content[runStart - 1]!;
		if (block.type !== "thinking" || block.thinking.trim().length === 0 || block.thinkingSignature) {
			break;
		}
		runStart--;
	}

	const blockCount = scanEnd - runStart;
	if (blockCount === 0) {
		return undefined;
	}

	const reasoningBlocks: string[] = [];
	for (let index = runStart; index < scanEnd; index++) {
		const block = content[index]!;
		if (block.type === "thinking") {
			reasoningBlocks.push(block.thinking.trim());
		}
	}

	return {
		reasoning: reasoningBlocks.join("\n\n"),
		strippedContent: content.slice(0, runStart),
		blockCount,
	};
}

/**
 * True when the assistant turn at `messages[index]` is immediately followed by
 * its hidden `interrupted-thinking` continuity message — the marker that a
 * trailing thinking run was demoted on user interrupt. The run stays on the
 * persisted/displayed assistant message; this flag tells the LLM path to drop it.
 */
function followedByInterruptedThinking(messages: AgentMessage[], index: number): boolean {
	const next = messages[index + 1];
	return next !== undefined && next.role === "custom" && next.customType === INTERRUPTED_THINKING_MESSAGE_TYPE;
}

/** Drop an incomplete trailing thinking run from an interrupted assistant in the LLM view. */
function stripDemotedThinkingForLlm(message: AssistantMessage): AssistantMessage {
	const demoted = demoteInterruptedThinking(message);
	return demoted ? { ...message, content: demoted.strippedContent } : message;
}

/**
 * Replay `xd://<device>` tool-call names under their bare device name. Sessions
 * saved before the agent loop canonicalized fallback-resolved names persist the
 * alias, which providers reject as a function name (#13352). Call ids are kept,
 * so call/result pairing is unchanged.
 */
function canonicalizeXdToolCallNames(message: AssistantMessage): AssistantMessage {
	let content: AssistantMessage["content"] | undefined;
	for (let i = 0; i < message.content.length; i++) {
		const block = message.content[i]!;
		if (block.type !== "toolCall") continue;
		const name = stripXdUrlPrefix(block.name);
		if (name === block.name) continue;
		content ??= message.content.slice();
		content[i] = { ...block, name };
	}
	return content ? { ...message, content } : message;
}

/** Non-whitespace text. Tolerates malformed blocks: transcripts replayed off
 *  disk predate current shapes, and a missing field must not throw. */
function hasText(content: { text?: unknown }): boolean {
	return typeof content.text === "string" && content.text.trim().length > 0;
}

/**
 * A block that is real output from the model.
 *
 * Everything the assistant can emit counts except two: unsigned thinking, which
 * is not provider-authenticated and not actionable, and Anthropic's `fallback`
 * marker, which records that the request was routed elsewhere rather than
 * carrying any output. A native image response often arrives with no text and
 * no tool call at all, so recognising only those would call it nothing.
 */
function isActionableContent(content: AssistantMessage["content"][number] | undefined): boolean {
	switch (content?.type) {
		case "toolCall":
		case "image":
		case "redactedThinking":
		case "anthropicServerTool":
			return true;
		case "text":
			return hasText(content);
		case "thinking":
			return typeof content.thinkingSignature === "string" && content.thinkingSignature.trim().length > 0;
		default:
			return false;
	}
}

/** Output the user or the agent loop can act on: reasoning alone does not count. */
function isDeliverableContent(content: AssistantMessage["content"][number] | undefined): boolean {
	return content?.type === "toolCall" || content?.type === "image" || (content?.type === "text" && hasText(content));
}

/** A `stop`/`toolUse` turn that produced nothing actionable. Any other stop
 *  reason is not an "empty stop": an `error`/`aborted` turn is a failure rather
 *  than an empty completion, and a `length` stop was cut off mid-output. */
export function isEmptyAssistantStop(message: Pick<AssistantMessage, "stopReason" | "content">): boolean {
	switch (message.stopReason) {
		case "stop":
			return !message.content.some(isActionableContent);
		case "toolUse":
			// An orphaned toolUse stop (no tool_use block) corrupts Anthropic history:
			// a later tool_result has nothing to anchor to. Thinking alone cannot anchor
			// a tool_result, so it does not rescue a toolUse stop here.
			return !message.content.some(
				content => content?.type === "toolCall" || (content?.type === "text" && hasText(content)),
			);
		default:
			return false;
	}
}

/**
 * True when this assistant turn actually produced output, making its model the
 * one that served the run.
 *
 * Attribution asks this from two places that MUST reach the same verdict: the
 * live session, which flips a fallback to "served", and the offline walk
 * replaying a transcript. `error` and `aborted` are both failures — a stalled or
 * dropped stream is finalized as `aborted` with its partial block still
 * attached, so a stop reason alone is not proof.
 *
 * Actionable content is required on top of the empty-stop rule, which only
 * inspects `stop`/`toolUse`. A `length` stop burns the whole output budget
 * without necessarily emitting anything usable, and every other stop reason
 * bypasses that rule entirely.
 */
export function assistantTurnProducedOutput(message: Pick<AssistantMessage, "stopReason" | "content">): boolean {
	if (message.stopReason === "error" || message.stopReason === "aborted") return false;
	return !isEmptyAssistantStop(message) && message.content.some(isActionableContent);
}

/**
 * True when the turn emitted text, a tool call, or an image. Stricter than
 * {@link assistantTurnProducedOutput}: signed reasoning is replay-worthy but
 * delivers nothing, so length-stop recovery in `checkCompaction` treats a
 * reasoning-only truncation as budget burned (retry) rather than a truncated
 * deliverable (keep), and only a delivered turn resets its retry cap.
 */
export function assistantTurnDelivered(message: Pick<AssistantMessage, "content">): boolean {
	return message.content.some(isDeliverableContent);
}

/** Extract the optional `__queueChipText` field from a CustomMessage's
 *  `details` blob. Safe over `unknown`; returns undefined when the field is
 *  absent or non-string. */
export function readQueueChipText(details: unknown): string | undefined {
	if (typeof details !== "object" || details === null) return undefined;
	const candidate = (details as { __queueChipText?: unknown }).__queueChipText;
	return typeof candidate === "string" ? candidate : undefined;
}

/** Explicit allowlist of `details` field names that are AgentSession-internal
 *  transient bookkeeping and MUST be removed before SessionManager persists
 *  the CustomMessageEntry to disk. Scoped intentionally narrow: only fields
 *  declared here are stripped. Adding a new entry is a deliberate, reviewed
 *  change — unrelated future payload fields are never silently dropped. */
export const INTERNAL_DETAILS_FIELDS = ["__queueChipText"] as const;

/** Return a `details` copy with every key in `INTERNAL_DETAILS_FIELDS`
 *  removed. Returns the input unchanged when there is nothing to strip
 *  (null/non-object, or no listed fields present) so callers don't pay a
 *  clone cost on the common path. */
export function stripInternalDetailsFields<T>(details: T | undefined): T | undefined {
	if (details == null || typeof details !== "object") return details;
	const obj = details as Record<string, unknown>;
	let hit = false;
	for (const key of INTERNAL_DETAILS_FIELDS) {
		if (key in obj) {
			hit = true;
			break;
		}
	}
	if (!hit) return details;
	const cleaned: Record<string, unknown> = { ...obj };
	for (const key of INTERNAL_DETAILS_FIELDS) {
		delete cleaned[key];
	}
	return cleaned as T;
}

type SteeringUserMessage =
	| (UserMessage & { steering: true })
	| (CustomMessage & {
			customType: typeof COLLAB_PROMPT_MESSAGE_TYPE;
			attribution: "user";
	  });

function isSteeringUserMessage(message: AgentMessage | undefined): message is SteeringUserMessage {
	if (message?.role === "user") return message.steering === true;
	return (
		message?.role === "custom" && message.customType === COLLAB_PROMPT_MESSAGE_TYPE && message.attribution === "user"
	);
}

function userMessageWithoutSteering(message: UserMessage): UserMessage {
	const { steering, ...rest } = message;
	void steering;
	return rest;
}

function renderSteeringEnvelope(message: string): string {
	return prompt.render(userInterjectionTemplate, { message });
}

function getArrayContentText(content: (TextContent | ImageContent)[]): string {
	let firstText: string | undefined;
	let textParts: string[] | undefined;
	for (const part of content) {
		if (part.type !== "text") continue;
		if (firstText === undefined) {
			firstText = part.text;
			continue;
		}
		if (textParts === undefined) {
			textParts = [firstText];
		}
		textParts.push(part.text);
	}
	return textParts === undefined ? (firstText ?? "") : textParts.join("\n");
}

function getArrayContentImages(content: (TextContent | ImageContent)[]): ImageContent[] {
	let images: ImageContent[] | undefined;
	for (const part of content) {
		if (part.type !== "image") continue;
		if (images === undefined) images = [];
		images.push(part);
	}
	return images ?? [];
}

function wrapSteeringUserMessage(message: SteeringUserMessage): UserMessage {
	const userMessage: UserMessage =
		message.role === "user"
			? userMessageWithoutSteering(message)
			: {
					role: "user",
					content: message.content,
					attribution: "user",
					timestamp: message.timestamp,
				};
	copyPerCallContextMessage(userMessage, message);
	copyLeftOutTurns(userMessage, message);
	if (typeof message.content === "string") {
		if (message.content.length === 0) return message.role === "user" ? message : userMessage;
		return { ...userMessage, content: renderSteeringEnvelope(message.content) };
	}

	const text = getArrayContentText(message.content);
	if (text.length === 0) return message.role === "user" ? message : userMessage;
	const content: (TextContent | ImageContent)[] = [{ type: "text", text: renderSteeringEnvelope(text) }];
	content.push(...getArrayContentImages(message.content));
	return { ...userMessage, content };
}

// One wrapper per steering message. Per-request transforms key on identity (the
// date/cwd reminder treats an unseen user turn as new), so a fresh wrapper each
// request would read as a never-sent turn. Owner edits evict it below; a cold
// message (see `forgetConvertMemo`) gets none.
const steeringWrapperCache = new WeakMap<object, UserMessage>();

export function wrapSteeringForModel(messages: AgentMessage[]): AgentMessage[] {
	// Wrap EVERY steering message, not just a trailing run. The wire bytes of a
	// steering message must be a pure function of the message itself, independent
	// of its position in the array. When only the trailing steer was wrapped, the
	// same persisted message was sent enveloped while it was the tail and raw once
	// the assistant's reply buried it — rewriting already-cached prefix bytes and
	// busting the provider prompt cache from that message onward on the next turn.
	let wrappedMessages: AgentMessage[] | undefined;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (!isSteeringUserMessage(message)) continue;
		let wrappedMessage = steeringWrapperCache.get(message);
		if (wrappedMessage === undefined) {
			wrappedMessage = wrapSteeringUserMessage(message);
			if (!isColdMessage(message)) steeringWrapperCache.set(message, wrappedMessage);
		}
		if (wrappedMessage === message) continue;
		if (wrappedMessages === undefined) {
			wrappedMessages = messages.slice();
		}
		wrappedMessages[i] = wrappedMessage;
	}
	return wrappedMessages ?? messages;
}

/** Result of filtering image blocks out of a `(TextContent | ImageContent)[]` array. */
interface StripContentResult {
	content: (TextContent | ImageContent)[];
	removed: number;
}

function stripImagesFromArrayContent(content: (TextContent | ImageContent)[]): StripContentResult {
	let removed = 0;
	const kept: (TextContent | ImageContent)[] = [];
	for (const part of content) {
		if (part.type === "image") {
			removed++;
		} else {
			kept.push(part);
		}
	}
	if (removed === 0) {
		return { content, removed };
	}
	// Avoid emitting an empty `content` array — providers reject zero-block user/tool
	// messages and the LLM still needs to see *something* where the image used to be.
	if (kept.length === 0) {
		kept.push({ type: "text", text: "[image removed]" });
	}
	return { content: kept, removed };
}

/**
 * Strip image content blocks from `message` in place. Returns the count of
 * images removed across `content` (every role that carries `ImageContent`),
 * manual Bash `images`, and any tool-result `details.images` payload. Callers MUST rewrite session
 * entries (`SessionManager.rewriteEntries`) and replay them through
 * `Agent.replaceMessages` afterwards so persisted state and provider-side
 * caches stay aligned with the mutated tree — `stripImagesFromMessage` is a
 * pure local mutation and intentionally does neither.
 */
export function stripImagesFromMessage(message: AgentMessage): number {
	const removed = walkImageSites(message, true);
	// The mutated message keeps its identity across context rebuilds, so drop its
	// cached estimate/convert before the next pass counts/converts the new shape.
	if (removed > 0) invalidateMessageCache(message);
	return removed;
}

/** Whether {@link stripImagesFromMessage} would remove an image from `message`, which stays unchanged. */
export function hasStrippableImages(message: AgentMessage): boolean {
	return walkImageSites(message, false) > 0;
}

/**
 * The one walk of `message`'s image sites behind both
 * {@link stripImagesFromMessage} and {@link hasStrippableImages}, so a role
 * whose images one of them finds the other never misses: image blocks in
 * `content` (every role that carries `ImageContent`), manual Bash `images`, a
 * tool result's `details.images`, and file mentions' attachments. Returns how
 * many images there are; with `strip`, also removes them in place.
 */
function walkImageSites(message: AgentMessage, strip: boolean): number {
	switch (message.role) {
		case "bashExecution": {
			const found = message.images?.length ?? 0;
			if (strip && found > 0) message.images = undefined;
			return found;
		}
		case "user":
		case "developer":
		case "custom":
		case "hookMessage": {
			if (typeof message.content === "string") return 0;
			const { content, removed } = stripImagesFromArrayContent(message.content);
			if (strip && removed > 0) {
				// All four roles type `content` as `string | (TextContent | ImageContent)[]`;
				// TypeScript can't narrow the assignment across the union, so cast once.
				(message as { content: typeof content }).content = content;
			}
			return removed;
		}
		case "toolResult": {
			const { content, removed: contentRemoved } = stripImagesFromArrayContent(message.content);
			if (strip && contentRemoved > 0) message.content = content;
			let found = contentRemoved;
			const details = message.details as { images?: unknown } | null | undefined;
			if (details && Array.isArray(details.images)) {
				const original = details.images as unknown[];
				const kept: unknown[] = [];
				for (const candidate of original) {
					const looksLikeImageBlock =
						!!candidate && typeof candidate === "object" && (candidate as { type?: unknown }).type === "image";
					if (looksLikeImageBlock) {
						found++;
					} else {
						kept.push(candidate);
					}
				}
				if (strip && kept.length !== original.length) {
					details.images = kept;
				}
			}
			return found;
		}
		case "fileMention": {
			let found = 0;
			for (const file of message.files) {
				if (!file.image) continue;
				if (strip) file.image = undefined;
				found++;
			}
			return found;
		}
		default:
			return 0;
	}
}

/**
 * Replace every `ImageContent` block in already-converted LLM {@link Message}s
 * with a text placeholder, returning a new array only when something changed.
 *
 * Unlike {@link stripImagesFromMessage} (which mutates persisted `AgentMessage`s
 * in place), this operates on the ephemeral provider-request view produced by
 * {@link convertToLlm}, so history on disk keeps its images while the outbound
 * request is scrubbed. Used to keep image blocks off the wire when the active
 * model has no vision support (or `images.blockImages` is set) — e.g. after
 * switching from a vision model to a text-only one mid-session (#5400).
 *
 * Consecutive placeholder texts collapse into one so a message that was nothing
 * but images does not balloon into a run of identical notes.
 */
export function replaceLlmImagesWithText(messages: Message[], placeholder: string): Message[] {
	let out: Message[] | undefined;
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role !== "user" && msg.role !== "developer" && msg.role !== "toolResult") continue;
		const content = msg.content;
		if (!Array.isArray(content) || !content.some(part => part.type === "image")) continue;
		const replaced: (TextContent | ImageContent)[] = [];
		for (const part of content) {
			if (part.type !== "image") {
				replaced.push(part);
				continue;
			}
			const prev = replaced[replaced.length - 1];
			if (prev?.type === "text" && prev.text === placeholder) continue;
			replaced.push({ type: "text", text: placeholder });
		}
		if (out === undefined) out = messages.slice();
		out[i] = { ...msg, content: replaced } as Message;
	}
	return out ?? messages;
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.stopUnconfirmed) {
		text += "\n\n(command cancelled, but its stop is not confirmed: it may still be running)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	text += formatOutputNotice(msg.meta);
	return text;
}

/**
 * Convert a PythonExecutionMessage to user message text for LLM context.
 */
export function pythonExecutionToText(msg: PythonExecutionMessage): string {
	let text = `Ran Python:\n\`\`\`python\n${msg.code}\n\`\`\`\n`;
	if (msg.output) {
		text += `Output:\n\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(execution cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nExecution failed with code ${msg.exitCode}`;
	}
	text += formatOutputNotice(msg.meta);
	return text;
}

export function sanitizeRehydratedOpenAIResponsesAssistantMessage(message: AssistantMessage): AssistantMessage {
	if (message.providerPayload?.type !== "openaiResponsesHistory") {
		return message;
	}
	// Only GitHub Copilot rejects replayed assistant-side native history on a
	// warmed (resumed) session with HTTP 401 — that is the sole reason this strip
	// exists. For every other Responses-family provider (OpenAI, OpenAI-Codex,
	// Azure) the encrypted reasoning and native response items are self-contained
	// and MUST survive rehydration: remote compaction replays them to rebuild
	// faithful native history (user + assistant turns + encrypted reasoning), and
	// same-model live turns reuse them for prompt-cache continuity. Stripping them
	// for all providers is what left resumed sessions compacting tool-call-only
	// history with no reasoning and no assistant prose.
	if (message.provider !== "github-copilot") {
		return message;
	}

	let didSanitizeContent = false;
	const sanitizedContent = message.content.map(block => {
		if (block.type !== "thinking" || block.thinkingSignature === undefined) {
			return block;
		}
		didSanitizeContent = true;
		return { ...block, thinkingSignature: undefined };
	});

	// Strip the assistant-side native replay payload entirely. After rehydration
	// it belongs to a previous live Copilot connection and replaying it on a
	// warmed session causes 401 rejections. User/developer payloads are preserved
	// separately by the caller.
	return {
		...message,
		...(didSanitizeContent ? { content: sanitizedContent } : {}),
		providerPayload: undefined,
	};
}

function customMessageContentToLlmContent(content: CustomMessage["content"]): (TextContent | ImageContent)[] {
	return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

function convertImageBearingCustomMessage(message: CustomMessage | HookMessage): Message[] | undefined {
	if (!isCustomMessageContent(message.content)) return undefined;
	if (typeof message.content === "string") return undefined;
	const textBlocks = message.content.filter((content): content is TextContent => content.type === "text");
	const imageBlocks = message.content.filter((content): content is ImageContent => content.type === "image");
	if (imageBlocks.length === 0) return undefined;

	const converted: Message[] = [];
	if (textBlocks.length > 0) {
		converted.push({
			role: "developer",
			content: textBlocks,
			attribution: message.attribution,
			timestamp: message.timestamp,
		});
	}
	converted.push({
		role: "user",
		content: [{ type: "text", text: `Images attached to ${message.customType}.` }, ...imageBlocks],
		attribution: message.attribution,
		timestamp: message.timestamp,
	});
	return converted;
}

/**
 * Per-message conversion result, keyed by message identity. `interruptedNext`
 * records the neighbor state the fragment was built against so an assistant
 * whose following {@link INTERRUPTED_THINKING_MESSAGE_TYPE} marker appears or
 * disappears is recomputed (its LLM view strips the trailing thinking run only
 * while that marker follows).
 *
 * WeakMap (not a symbol tag) is deliberate: `wrapSteeringForModel` and
 * `deobfuscateAgentMessages` spread messages into fresh variants with different
 * content; a symbol-keyed fragment would ride that spread and mis-convert the
 * copy. Identity keying keeps the cache off spread copies.
 *
 * A cold session entry's message keeps its identity while its bodies leave
 * memory for the store, so no fragment is kept for it while it is cold
 * ({@link forgetConvertMemo}): one would hold the bodies for the session's life.
 */
interface ConvertMemoEntry {
	interruptedNext: boolean;
	fragment: Message[];
}
const convertCache = new WeakMap<object, ConvertMemoEntry>();

// Array-level shortcuts over the per-message memo. The live agent mutates one
// `AgentMessage[]` identity across a turn: appending new messages and swapping
// the streaming tail (`context.messages[len-1] = partial → trailing`). Between
// owner invalidations (prune/shake/strip bump `convertGeneration`) and for a
// given array identity, only the last index is ever swapped and the array only
// grows — interior prefix messages are immutable. That invariant lets two
// shortcuts skip the O(N) re-walk:
//   - exact-repeat: same array, same length, same generation, same tail identity
//     → hand back the same outer array.
//   - slice-on-growth: same array, same generation, length grew → copy the
//     unchanged prefix output and reconvert only the neighbor-sensitive boundary
//     message plus the appended suffix.
// The tail-identity guard on exact-repeat catches the streaming snapshot swap
// (partial → trailing is a fresh identity), so a settled tail is never served
// from a stale mid-stream fragment.
interface ConvertArrayMemo {
	generation: number;
	length: number;
	output: Message[];
	tail: AgentMessage | undefined;
	prefixOutputLen: number;
	/**
	 * Turns a rebuild left out after a message before the tail wait on what follows them: only non-boundary rows do
	 * ({@link leftOutTurnsAt}). Growth may put them back, which slice-on-growth would not see.
	 */
	leftOutOpen: boolean;
}

let convertGeneration = 0;
const convertArrayCache = new WeakMap<AgentMessage[], ConvertArrayMemo>();

/** Drop the outer-array shortcut when an owner replaces a live history in place. */
export function invalidateConvertToLlmArrayCache(messages: AgentMessage[]): void {
	convertArrayCache.delete(messages);
}

/** Replace a live message array in place and drop any cached conversion of it. */
export function replaceLiveMessages(live: AgentMessage[], replacement: readonly AgentMessage[]): void {
	live.splice(0, live.length, ...replacement);
	invalidateConvertToLlmArrayCache(live);
}
registerMessageCacheInvalidator(message => {
	forgetConvertMemo(message);
	convertGeneration++;
});

/**
 * Drop the conversion of `message` that {@link convertToLlm} and
 * {@link wrapSteeringForModel} keep, for a session entry's message going cold:
 * its bodies leave memory, and a kept conversion would hold them. While the
 * message is cold, neither keeps a new one.
 */
export function forgetConvertMemo(message: object): void {
	convertCache.delete(message);
	steeringWrapperCache.delete(message);
	withoutLeftOutTurnsCache.delete(message as AgentMessage);
}

/** Convert one message to its LLM fragment. `interruptedNext` is true only for an
 *  assistant turn immediately followed by its interrupted-thinking marker. */
function convertOne(m: AgentMessage, interruptedNext: boolean): Message[] {
	switch (m.role) {
		case "bashExecution":
			if (m.excludeFromContext) {
				return [];
			}
			return [
				{
					role: "user",
					content: [{ type: "text", text: bashExecutionToText(m) }, ...(m.images ?? [])],
					attribution: "user",
					timestamp: m.timestamp,
				},
			];
		case "pythonExecution":
			if (m.excludeFromContext) {
				return [];
			}
			return [
				{
					role: "user",
					content: [{ type: "text", text: pythonExecutionToText(m) }],
					attribution: "user",
					timestamp: m.timestamp,
				},
			];
		case "fileMention": {
			// One `fileMention` can mix `@notes.md` (text) and `@screenshot.png` (image)
			// in the same turn (`generateFileMentionMessages` packs every `@…` into a
			// single message). Splitting by image presence keeps text-only mentions on
			// the higher-priority `developer` slot while routing image attachments
			// through `user`, the only Responses content slot that legitimately accepts
			// `input_image` (Codex chatgpt.com /codex/responses rejects everything else
			// with `Invalid value: 'input_image'`, #3443).
			const textFiles = m.files.filter(file => !file.image);
			const imageFiles = m.files.filter(file => file.image);
			const out: Message[] = [];
			if (textFiles.length > 0) {
				const text = textFiles.map(file => wrapFileMention(file.path, file.content)).join("\n");
				out.push({
					role: "developer",
					content: [{ type: "text" as const, text }],
					attribution: "user",
					timestamp: m.timestamp,
				});
			}
			if (imageFiles.length > 0) {
				const text = imageFiles.map(file => wrapFileMention(file.path, file.content)).join("\n");
				const content: (TextContent | ImageContent)[] = [{ type: "text" as const, text }];
				for (const file of imageFiles) {
					if (file.image) content.push(file.image);
				}
				out.push({
					role: "user",
					content,
					attribution: "user",
					timestamp: m.timestamp,
				});
			}
			return out;
		}
		case "custom": {
			if (!isCustomMessageContent(m.content)) return [];
			if (m.customType === SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE) {
				return [
					{
						role: "developer",
						content: customMessageContentToLlmContent(m.content),
						promptChange: true,
						attribution: m.attribution,
						timestamp: m.timestamp,
					},
				];
			}
			if (m.customType === ADDITIONAL_TOOLS_MESSAGE_TYPE) {
				const details = m.details as AdditionalToolsDetails | undefined;
				if (!Array.isArray(details?.tools)) return [];
				return [
					{
						role: "developer",
						content: customMessageContentToLlmContent(m.content),
						additionalTools: details.tools,
						attribution: m.attribution,
						timestamp: m.timestamp,
					},
				];
			}
			if (isSteeringUserMessage(m)) {
				const converted = convertMessageToLlm(wrapSteeringUserMessage(m));
				return converted ? [converted] : [];
			}
			if (isUserInvokedSkillPrompt(m)) {
				const converted: UserMessage & InputThinkingOwner = {
					role: "user",
					content: customMessageContentToLlmContent(m.content),
					attribution: "user",
					timestamp: m.timestamp,
				};
				const owner = inputThinkingOwner(m);
				if (owner) converted[INPUT_THINKING_OWNER] = owner;
				return [converted];
			}
			const split = convertImageBearingCustomMessage(m);
			if (split) return split;
			const converted = convertMessageToLlm(m);
			return converted ? [converted] : [];
		}
		case "hookMessage": {
			if (!isCustomMessageContent(m.content)) return [];
			const split = convertImageBearingCustomMessage(m);
			if (split) return split;
			const converted = convertMessageToLlm(m);
			return converted ? [converted] : [];
		}
		case "assistant": {
			// Persisted/displayed messages retain interrupted thinking. Signed or
			// encrypted blocks replay natively; incomplete unsigned runs are
			// stripped whether or not they were long enough for a continuity note.
			const userInterrupted = m.stopReason === "aborted" && isUserInterruptAbort(m);
			const source = interruptedNext || userInterrupted ? stripDemotedThinkingForLlm(m) : m;
			// An empty interrupted response still carries the controls its request
			// sent (e.g. an Anthropic `tool_removal`); later requests replay them from it.
			if (userInterrupted && !interruptedNext && source.content.length === 0 && m.requestControls === undefined) {
				return [];
			}
			const converted = convertMessageToLlm(canonicalizeXdToolCallNames(source));
			return converted ? [converted] : [];
		}
		case "branchSummary":
		case "compactionSummary":
		case "user":
		case "developer": {
			// Core roles share one transformer with agent-core —
			// duplicating them here is how snapcompact frames once
			// silently fell off the provider request.
			const converted = convertMessageToLlm(m);
			return converted ? [converted] : [];
		}
		case "toolResult": {
			// Same pre-canonicalization history as `canonicalizeXdToolCallNames`;
			// Gemini replays the result under this name.
			const toolName = stripXdUrlPrefix(m.toolName);
			const converted = convertMessageToLlm(toolName === m.toolName ? m : { ...m, toolName });
			return converted ? [converted] : [];
		}
		default:
			m satisfies never;
			return [];
	}
}

/**
 * Converts `messages[index]` with its neighbor-sensitive state.
 * {@link convertToLlm} and {@link convertMessagesForContextView} both go
 * through here so the viewer cannot drift from the per-message conversion that
 * gets sent; a filter or reorder added outside this helper must be mirrored in
 * both.
 */
function convertMessageAt(
	messages: AgentMessage[],
	index: number,
	convert: (m: AgentMessage, interruptedNext: boolean) => Message[],
): Message[] {
	const m = messages[index];
	return convert(m, m.role === "assistant" && followedByInterruptedThinking(messages, index));
}

/**
 * Custom session entry type durably recording `{ entryId }` of a failed assistant turn that Retry or resume replaced,
 * or `{ entryId, dropped: true }` when the live context dropped the turn without a Retry replacing it. A rebuild
 * leaves the turn out either way; a manual Retry may still select a `dropped: true` turn until Retry's own entry marks
 * it replaced.
 */
export const RETRY_REPLACED_TURN_ENTRY_TYPE = "retry-replaced-turn";

/**
 * The id of the session entry that stores an assistant message. A live reply gets it when it is persisted. A
 * model-context rebuild hands out a reply that failed, was stopped or was cut off as a copy that has it, and every
 * other reply as stored; a display transcript hands out every reply as stored. A later Retry, resume or drop then finds
 * the entry by id: the content a rebuild hands out can differ from the stored text (secrets are unmasked), and a
 * content match would then miss.
 */
export const kPersistedSessionEntryId = Symbol("persistedSessionEntryId");

/** An assistant message that knows the session entry storing it ({@link kPersistedSessionEntryId}). */
export type PersistedAssistantMessage = AssistantMessage & { [kPersistedSessionEntryId]?: string };

/**
 * An assistant reply that came from outside the agent's runs: an external event's `message_end`, which no model request
 * of a run answered, so it is no run's answer and no evidence of one. The session stamps it at that `message_end`
 * ({@link markReplyOutsideRuns}), before the message is queued for persistence, so the stamp is stored with the reply
 * and every copy of the reply keeps it: the copy a model-context rebuild hands out for a failed or cut-off reply, the
 * carrier copy of the message before a dropped turn, the context a reload or a tree navigation reads back from the
 * session file, the rows a dropped turn's branch copies, and a resumed process. A set of the reply objects kept none
 * of them. A reply stored before the stamp existed reads as a run's. Providers build their wire messages from named
 * fields and never send it.
 */
export type ReplyOutsideRuns = AssistantMessage & { outsideRuns?: true };

/**
 * Stamps `message` as a reply from outside the agent's runs ({@link ReplyOutsideRuns}). Such a reply records no run's id
 * ({@link runIdOf}), also when it is a copy of a run's reply: a copied id is cleared here.
 */
export function markReplyOutsideRuns(message: AssistantMessage): void {
	(message as ReplyOutsideRuns).outsideRuns = true;
	clearRunId(message);
}

/** Whether `message` is a reply from outside the agent's runs ({@link ReplyOutsideRuns}). */
export function isReplyOutsideRuns(message: AgentMessage): boolean {
	return message.role === "assistant" && (message as ReplyOutsideRuns).outsideRuns === true;
}

/**
 * Stamps `message`, an assistant reply or a tool result an external event's `message_end` ended, as one from outside
 * the agent's runs, by the stamp a reply has ({@link ReplyOutsideRuns}): it records no run's id ({@link runIdOf}), also
 * when it is a copy of a run's message.
 */
export function markOutsideRuns(message: AgentMessage): void {
	if (message.role === "assistant") {
		markReplyOutsideRuns(message);
	} else if (message.role === "toolResult") {
		Object.assign(message, { outsideRuns: true });
		clearRunId(message);
	}
}

/** Whether `message` is an assistant reply or a tool result from outside the agent's runs ({@link markOutsideRuns}). */
export function isFromOutsideRuns(message: AgentMessage): boolean {
	if (message.role !== "assistant" && message.role !== "toolResult") return false;
	return "outsideRuns" in message && message.outsideRuns === true;
}

/**
 * A message one of the agent's runs wrote: each assistant turn of a run (with its tool calls) and each tool result it
 * writes (a call's result, the placeholder result of a call that never ran) records the run's id. The session makes
 * the id at random when the run starts, never from anything a message holds ({@link markRunMessage}): two runs can
 * write replies with one persistence key and one tool-call id, and a reply from outside the runs can copy both, but no
 * two runs have one id, and a message from outside the runs records none ({@link markOutsideRuns}). Which run's a turn,
 * a tool result or a kept turn is, is read from this id; the persistence key and the tool-call ids are checked only
 * after it. A message that records no id and has no outside stamp was stored before run ids existed, or is a record
 * the session wrote itself (the abort record of a cut-off turn, the results of its interrupted calls): the rules from
 * before run ids apply to it. The id is omp's own record, a local field (`LOCAL_MESSAGE_FIELDS`): `stream` and
 * `streamSimple` hand a provider each message without it (`toProviderContext`), so no request carries it, and a
 * message that records one does not type-check as a `ProviderMessage`.
 */
export type RunMessage = (AssistantMessage | ToolResultMessage) & { runId?: string };

/** Records that `message`, an assistant turn or a tool result, is one of run `runId`'s ({@link RunMessage}). */
export function markRunMessage(message: AgentMessage, runId: string): void {
	if (message.role === "assistant" || message.role === "toolResult") (message as RunMessage).runId = runId;
}

/** Clears the run id `message` carries: a message from outside the runs records none ({@link RunMessage}). */
export function clearRunId(message: AgentMessage): void {
	if ("runId" in message) delete (message as RunMessage).runId;
}

/**
 * The id of the run that wrote `message` ({@link RunMessage}); undefined for a message no run wrote (one from outside
 * the runs, a user or custom message, a record the session wrote) and for one stored before run ids.
 */
export function runIdOf(message: AgentMessage | undefined): string | undefined {
	if (message === undefined || (message.role !== "assistant" && message.role !== "toolResult")) return undefined;
	if (isFromOutsideRuns(message)) return undefined;
	const runId = (message as RunMessage).runId;
	return typeof runId === "string" ? runId : undefined;
}

/**
 * Whether `result` is the result of one of `turn`'s calls: it has the id of one of the turn's calls, and a run's result
 * ({@link runIdOf}) is only its own run's turn's. A run's turn takes no result from outside the runs
 * ({@link isFromOutsideRuns}), and no result of another run, though either has the call's id; nor is one of the run's
 * results for a call the turn did not make. A result that records no id and has no outside stamp (stored before run
 * ids, or the session's own) pairs by the call id alone, as before run ids, as does a turn from outside the runs or one
 * stored before run ids with any result that records no run id.
 */
export function isResultOfTurn(turn: AgentMessage, result: AgentMessage): result is ToolResultMessage {
	if (turn.role !== "assistant" || result.role !== "toolResult") return false;
	const resultRunId = runIdOf(result);
	if (resultRunId !== undefined) {
		if (resultRunId !== runIdOf(turn)) return false;
	} else if (isFromOutsideRuns(result) && runIdOf(turn) !== undefined) {
		return false;
	}
	return turn.content.some(block => block.type === "toolCall" && block.id === result.toolCallId);
}

/**
 * `messages` without the replies from outside the agent's runs at their end ({@link isReplyOutsideRuns}), also those
 * among the synthetic tool results there: a reply from outside the runs can arrive at a failed turn's message_end,
 * before the loop writes the placeholder results of its calls, which belong to the run's turn. The history a run that
 * sends its last input again, or continues from its kept failed turn, starts on. The replies stay where they are in
 * the agent's messages; the request that replays the input they followed, or continues the turn, carries none of them.
 */
export function withoutTrailingRepliesOutsideRuns(messages: readonly AgentMessage[]): AgentMessage[] {
	let end = messages.length;
	while (end > 0 && (isReplyOutsideRuns(messages[end - 1]!) || isSyntheticToolResultMessage(messages[end - 1]))) end--;
	return [...messages.slice(0, end), ...messages.slice(end).filter(message => !isReplyOutsideRuns(message))];
}

/** The stored entry each message a session context build handed out stands for ({@link projectedEntryId}). */
const projectedEntries = new WeakMap<object, string>();

/**
 * The id of the stored entry `message` stands for, when a session context build handed it out (the stored message
 * itself, or the copy it made: a custom message, a summary, a failed or cut reply, a carrier of left-out turns) or
 * when it is a copy of such a message ({@link copyProjectedEntry}); `undefined` for a message only the live context
 * holds.
 */
export function projectedEntryId(message: object): string | undefined {
	return projectedEntries.get(message);
}

/** Record that a session context build handed out `message` for the stored entry `entryId`. */
export function markProjectedEntry(message: object, entryId: string): void {
	projectedEntries.set(message, entryId);
}

/** Record that `copy`, made from `message`, stands for the stored entry `message` stands for. */
export function copyProjectedEntry(copy: object, message: object): void {
	const entryId = projectedEntries.get(message);
	if (entryId !== undefined) projectedEntries.set(copy, entryId);
}

/**
 * Give `copy`, made from the live message `message`, what `message` knows of where it came from: the stored entry it
 * stands for ({@link copyProjectedEntry}), and, for a compaction summary, the compaction its archive is read from
 * (`copyCompactionSummaryEntry`). Every place that copies a live message for the conversation goes through this.
 */
export function copyEntryProvenance(copy: AgentMessage, message: AgentMessage): void {
	copyProjectedEntry(copy, message);
	copyCompactionSummaryEntry(copy, message);
}

/** True when a message is kept out of model context (e.g. `!!` bash or `$$` python runs). */
export function isExcludedFromContext(message: AgentMessage): boolean {
	return "excludeFromContext" in message && message.excludeFromContext === true;
}

/** Cached carrier copies with {@link kLeftOutTurns} stripped, keeping message identity stable across requests. */
const withoutLeftOutTurnsCache = new WeakMap<AgentMessage, AgentMessage>();

/**
 * `message` without any carried {@link kLeftOutTurns}, cached by identity so per-request hook projection tracking
 * (`ExtensionRunner.#contextProjections`) and conversion caches see the same carrier identity across requests.
 */
export function withoutLeftOutTurns<T extends AgentMessage>(message: T): T {
	if (getLeftOutTurns(message) === undefined) return message;
	const cached = withoutLeftOutTurnsCache.get(message);
	if (cached !== undefined) return cached as T;
	const bare: T & LeftOutTurnsCarrier = { ...message };
	delete bare[kLeftOutTurns];
	withoutLeftOutTurnsCache.set(message, bare);
	return bare;
}

/**
 * Whether `message` is no continuation boundary: a per-call context message, a row excluded from model context
 * (`excludeFromContext`), an eval runtime snapshot (which reaches the model as runtime context but is not a
 * conversation turn), a custom or hook row with malformed content, or a non-user `custom` message that carries no
 * durable `startedTurn: true` evidence (including `triggerTurn: false` notes and legacy custom rows written by older
 * builds where it is ambiguous whether the row started a turn).
 */
export function isNoContinuationBoundary(message: AgentMessage): boolean {
	return (
		isPerCallContextMessage(message) ||
		isExcludedFromContext(message) ||
		((message.role === "custom" || message.role === "hookMessage") && !isCustomMessageContent(message.content)) ||
		(message.role === "custom" && !isUserAuthoredMessage(message) && message.startedTurn !== true) ||
		isEvalStateContext(message)
	);
}

/**
 * The first real continuation boundary after `messages[index]`; undefined when none follows.
 * Skips the rows that are no continuation boundary ({@link isNoContinuationBoundary}). If a skipped row itself carries
 * a failed assistant turn (e.g. a Retry past a custom note that failed again as F2), that assistant turn is returned
 * so the earlier failure on `messages[index]` is not restored.
 * The live context still held the turns left out after `messages[index]` ({@link getLeftOutTurns}) when it sent that
 * boundary, unless it is an assistant turn: a retry drops a failed turn before asking again, and the retry's answer
 * comes next.
 */
export function messageAfterLeftOutTurns(messages: readonly AgentMessage[], index: number): AgentMessage | undefined {
	for (let next = index + 1; next < messages.length; next++) {
		const message = messages[next];
		if (isNoContinuationBoundary(message)) {
			const interveningAssistant = getLeftOutTurns(message)?.find(turn => turn.role === "assistant");
			if (interveningAssistant) return interveningAssistant;
			continue;
		}
		return message;
	}
	return undefined;
}

/**
 * The turns a session rebuild left out right after `messages[index]` ({@link getLeftOutTurns}), and whether they go
 * back into the request history after it: the live context held them until a retry dropped them, so they go back
 * where a real continuation boundary other than an assistant turn follows ({@link messageAfterLeftOutTurns}). `open`
 * when only non-boundary rows follow them: a message appended later decides. Undefined when none were left out there.
 */
function leftOutTurnsAt(
	messages: readonly AgentMessage[],
	index: number,
): { turns: readonly LeftOutTurn[]; back: boolean; open: boolean } | undefined {
	const turns = getLeftOutTurns(messages[index]);
	if (!turns?.length) return undefined;
	const next = messageAfterLeftOutTurns(messages, index);
	return { turns, back: next !== undefined && next.role !== "assistant", open: next === undefined };
}

/**
 * Restores left-out failed turns ({@link getLeftOutTurns}) into a request-history copy before extension `context`
 * hooks run, without mutating `Agent.state.messages`. Each carrier is replaced with its cached
 * {@link withoutLeftOutTurns} copy so neither `emitContext` (which runs `structuredClone`, dropping symbol properties)
 * nor `convertToLlm` relies on the carrier symbol afterwards or revives an uncontinued tail after a hook appends
 * per-call messages.
 */
export function restoreLeftOutTurns(messages: AgentMessage[]): AgentMessage[] {
	let hasCarrier = false;
	for (let i = 0; i < messages.length; i++) {
		if (getLeftOutTurns(messages[i]) !== undefined) {
			hasCarrier = true;
			break;
		}
	}
	if (!hasCarrier) return messages;
	const restored: AgentMessage[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		const leftOut = leftOutTurnsAt(messages, i);
		if (leftOut) {
			restored.push(withoutLeftOutTurns(message));
			if (leftOut.back) restored.push(...leftOut.turns);
		} else {
			restored.push(getLeftOutTurns(message) !== undefined ? withoutLeftOutTurns(message) : message);
		}
	}
	return restored;
}

/** A converted viewer message and its position in the source and converted histories. */
export interface ContextViewMessage {
	message: Message;
	sourceIndex: number;
	/** The source message this converted message came from (the restored turn itself for left-out turns). */
	sourceMessage: AgentMessage;
	convertedIndex: number;
}

/**
 * Convert history for inspection without reading or populating the per-message
 * and array conversion caches. Steering messages show the envelope
 * {@link wrapSteeringForModel} sends (sharing its wrapper cache); it maps
 * one-to-one, so source indices hold. Mirrors the {@link convertToLlm} loop
 * through {@link convertMessageAt}, then drops API-level provider refusals
 * like the send path's `filterProviderReplayMessages`, since they are never
 * replayed.
 *
 * Kept separate from `convertToLlm` because the viewer needs source indices:
 * reporting them from `convertToLlm` would add a per-message callback and
 * disable its cache shortcuts, a cost every request would pay even when
 * `/context` is never opened.
 */
export function convertMessagesForContextView(messages: AgentMessage[]): ContextViewMessage[] {
	const modelMessages = wrapSteeringForModel(messages);
	const result: ContextViewMessage[] = [];
	const add = (fragment: readonly Message[], sourceIndex: number, sourceMessage: AgentMessage) => {
		for (const message of fragment) {
			if (message.role === "assistant" && isProviderRefusalMessage(message)) continue;
			result.push({ message, sourceIndex, sourceMessage, convertedIndex: result.length });
		}
	};
	for (let sourceIndex = 0; sourceIndex < modelMessages.length; sourceIndex++) {
		add(convertMessageAt(modelMessages, sourceIndex, convertOne), sourceIndex, messages[sourceIndex]);
		const leftOut = leftOutTurnsAt(modelMessages, sourceIndex);
		if (!leftOut?.back) continue;
		for (const turn of leftOut.turns) add(convertOne(turn, false), sourceIndex, turn);
	}
	return result;
}

/** Cached per-message conversion. Reuses the stored fragment while identity and
 *  `interruptedNext` neighbor state hold; recomputes on a neighbor flip. */
function convertOneCached(m: AgentMessage, interruptedNext: boolean): Message[] {
	const cached = convertCache.get(m);
	if (cached !== undefined && cached.interruptedNext === interruptedNext) return cached.fragment;
	const fragment = convertOne(m, interruptedNext);
	for (const message of fragment) copyPerCallContextMessage(message, m);
	// Its mark of a reply left out follows its last fragment. The turns a rebuild left out after it do not: the
	// conversion puts them back itself ({@link leftOutTurnsAt}).
	const last = fragment.at(-1);
	if (last) copyReplyLeftOut(last, m);
	if (!isColdMessage(m)) convertCache.set(m, { interruptedNext, fragment });
	return fragment;
}

/**
 * Marks the developer message that ends `out` as followed by a reply the conversion left out ({@link isReplyLeftOut}),
 * on a copy: the request that got that reply ended with it.
 */
function markReplyLeftOutAtEnd(out: Message[]): void {
	const last = out.at(-1);
	if (last?.role !== "developer" || isReplyLeftOut(last)) return;
	const marked: Message & ReplyLeftOutCarrier = { ...last };
	markReplyLeftOut(marked);
	out[out.length - 1] = marked;
}

/**
 * Appends the fragments of `turns`, put back after a message ({@link leftOutTurnsAt}), to `out`, each converted as
 * {@link convertToLlm} converts a message: none is followed by its interrupted-thinking marker, which a rebuild keeps
 * with the turn instead of leaving it out.
 */
function pushLeftOutTurns(out: Message[], turns: readonly LeftOutTurn[]): void {
	for (const turn of turns) {
		const fragment = convertOneCached(turn, false);
		for (const msg of fragment) out.push(msg);
		if (fragment.length === 0 && turn.role === "assistant") markReplyLeftOutAtEnd(out);
	}
}

/** A turn the user wrote: a user message, or a user-initiated custom prompt (`/skill:`, collab). */
export function isUserAuthoredMessage(message: AgentMessage): boolean {
	return message.role === "user" || (message.role === "custom" && isUserTurnInitiator(message));
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction's generateSummary (for summarization)
 * - Custom extensions and tools
 *
 * Settled history converts once and is reused per message identity: an
 * append-only turn on the same array re-pays only the new suffix, and an
 * unchanged re-convert of the same array hands back the same outer `Message[]`.
 * Owner mutations (prune/shake/strip-images) invalidate the affected message
 * through the shared registry before the next pass.
 *
 * {@link convertMessagesForContextView} mirrors this loop through
 * {@link convertMessageAt}; it stays separate so the index mapping `/context`
 * needs adds no cost here.
 */
export function convertToLlm(messages: AgentMessage[]): Message[] {
	const len = messages.length;
	const memo = convertArrayCache.get(messages);
	const sameGeneration = memo !== undefined && memo.generation === convertGeneration;
	const tail = len > 0 ? messages[len - 1] : undefined;

	// Exact-repeat: same array, same length, same trailing identity → reuse the
	// outer array. The tail-identity check rejects the streaming snapshot swap
	// (partial → settled trailing keeps array identity/length but mints a fresh
	// tail), so a settled tail never reads a stale mid-stream fragment.
	if (sameGeneration && memo.length === len && tail === memo.tail) {
		return memo.output;
	}

	// Slice-on-growth: same array grew by append. Every interior message is
	// immutable under one array identity, so copy the unchanged prefix output
	// (messages[0 .. lastLen-1)) and reconvert only the old boundary message
	// (neighbor-sensitive: a following interrupted-thinking marker may now exist,
	// or a message after the turns a rebuild left out after it) plus the
	// appended suffix. The boundary-identity check (old tail still sits at its
	// old index) rejects an in-place interior splice-replace that grew the array
	// while swapping earlier identities, forcing a full rebuild; so does a
	// prefix whose left-out turns wait on what comes after it.
	let out: Message[];
	let start: number;
	if (
		sameGeneration &&
		len > memo.length &&
		memo.length > 0 &&
		messages[memo.length - 1] === memo.tail &&
		memo.prefixOutputLen <= memo.output.length &&
		!memo.leftOutOpen
	) {
		out = memo.output.slice(0, memo.prefixOutputLen);
		start = memo.length - 1;
	} else {
		out = [];
		start = 0;
	}

	// Output length contributed by messages[0 .. len-1), captured when the loop
	// reaches the final index so the next growth can reuse this prefix.
	let prefixOutputLen = 0;
	let leftOutOpen = false;
	for (let i = start; i < len; i++) {
		if (i === len - 1) prefixOutputLen = out.length;
		const fragment = convertMessageAt(messages, i, convertOneCached);
		for (const msg of fragment) out.push(msg);
		// Only an empty interrupted turn converts to nothing.
		if (fragment.length === 0 && messages[i].role === "assistant") markReplyLeftOutAtEnd(out);
		const leftOut = leftOutTurnsAt(messages, i);
		if (leftOut?.back) pushLeftOutTurns(out, leftOut.turns);
		else if (leftOut?.open && i < len - 1) leftOutOpen = true;
	}
	if (len === 0) prefixOutputLen = 0;

	// Record for the next call's shortcuts. `out` is a fresh array (slice or new),
	// so a prior caller holding the previous memo output never sees it grow.
	convertArrayCache.set(messages, {
		generation: convertGeneration,
		length: len,
		output: out,
		tail,
		prefixOutputLen,
		leftOutOpen,
	});
	return out;
}
