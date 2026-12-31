/**
 * Failed turns a context rebuild leaves out, carried so that a later request still sends them.
 *
 * The live context keeps a failed or stopped turn until a retry or a dead end drops it, so each request meanwhile
 * sends the turn: its text, its tool calls with their results, and the request controls the provider places with the
 * turn counted. A context rebuilt from the session (reopen, `/resume`, compaction) must not end on such a turn or
 * continue from it. The turn rides on the message before it instead, and goes back into the request history once a
 * later turn follows.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { registerMessageCacheInvalidator } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { isExcludedFromContext } from "@oh-my-pi/pi-agent-core/message-context";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isRecord } from "@oh-my-pi/pi-utils";
import { isEvalStateContext } from "../eval/state";
import type { SessionEntry } from "./session-entries";
import { isCustomMessageContent, isUserTurnInitiator } from "./transcript/messages";

/**
 * Custom session entry type recording `{ entryId }` of a failed assistant turn that Retry or a resume replaced, or
 * `{ entryId, dropped: true }` when the live context dropped the turn without a Retry. A rebuild leaves the turn and
 * its tool results out either way; a manual Retry may still select a turn that is only dropped. An automatic retry
 * marks the turns it recovered or gave up on with `AssistantMessage.retryRecovery`.
 */
export const RETRY_REPLACED_TURN_ENTRY_TYPE = "retry-replaced-turn";

/** The id of the turn `entry` marks replaced or dropped, and which of the two; undefined for any other entry. */
export function retryReplacedTurn(entry: SessionEntry): { entryId: string; dropped: boolean } | undefined {
	if (entry.type !== "custom" || entry.customType !== RETRY_REPLACED_TURN_ENTRY_TYPE) return undefined;
	const { data } = entry;
	if (!isRecord(data) || typeof data.entryId !== "string") return undefined;
	return { entryId: data.entryId, dropped: data.dropped === true };
}

/** A failed assistant turn, or a tool result paired with one of its calls. */
export type LeftOutTurn = AssistantMessage | ToolResultMessage;

/** Symbol-keyed, so the turns reach neither the session file nor the provider with the message that carries them. */
const kLeftOutTurns = Symbol("agent.message.leftOutTurns");

type LeftOutTurnsCarrier = object & { [kLeftOutTurns]?: readonly LeftOutTurn[] };

/** The turns a rebuild left out right after `message`, oldest first. */
export function getLeftOutTurns(message: LeftOutTurnsCarrier): readonly LeftOutTurn[] | undefined {
	return message[kLeftOutTurns];
}

/** A copy of `message` that carries `turns`; without any, it carries none. */
export function withLeftOutTurns<T extends AgentMessage>(message: T, turns: readonly LeftOutTurn[]): T {
	const carrier: T & LeftOutTurnsCarrier = { ...message };
	if (turns.length > 0) carrier[kLeftOutTurns] = turns;
	else delete carrier[kLeftOutTurns];
	return carrier;
}

/** Copies the turns left out after `source` to its projected message. */
export function copyLeftOutTurns(target: LeftOutTurnsCarrier, source: LeftOutTurnsCarrier): void {
	const turns = source[kLeftOutTurns];
	if (turns !== undefined) target[kLeftOutTurns] = turns;
}

/** By identity, so request hooks and conversion caches see the same message on every request. */
const withoutLeftOutTurnsCache = new WeakMap<AgentMessage, AgentMessage>();
registerMessageCacheInvalidator(message => withoutLeftOutTurnsCache.delete(message));

/** `message` without the turns it carries. */
export function withoutLeftOutTurns<T extends AgentMessage>(message: T): T {
	if (getLeftOutTurns(message) === undefined) return message;
	const cached = withoutLeftOutTurnsCache.get(message);
	if (cached !== undefined) return cached as T;
	const bare = withLeftOutTurns(message, []);
	withoutLeftOutTurnsCache.set(message, bare);
	return bare;
}

/** Whether `message` is no part of the conversation: per-call context, a row the model never gets, an eval snapshot. */
function isOutsideConversation(message: AgentMessage): boolean {
	return (
		isPerCallContextMessage(message) ||
		isExcludedFromContext(message) ||
		((message.role === "custom" || message.role === "hookMessage") && !isCustomMessageContent(message.content)) ||
		isEvalStateContext(message)
	);
}

/**
 * Whether `message` is a custom row with no evidence that a run took it as its input, so an answer after it may be a
 * retry's. Every custom row a session stored before `startedTurn` existed is one.
 */
function mayTrailTurn(message: AgentMessage): boolean {
	return message.role === "custom" && !isUserTurnInitiator(message) && message.startedTurn !== true;
}

/**
 * The message that decides whether the turns left out after `messages[index]` go back: the first one past the rows
 * that do not end a turn. A failed turn such a row carries comes first and is returned instead, since it answered the
 * retry of the turns before it. Undefined when no such message follows.
 */
export function messageAfterLeftOutTurns(messages: readonly AgentMessage[], index: number): AgentMessage | undefined {
	for (let next = index + 1; next < messages.length; next++) {
		const message = messages[next];
		if (!isOutsideConversation(message) && !mayTrailTurn(message)) return message;
		const failedAgain = getLeftOutTurns(message)?.find(turn => turn.role === "assistant");
		if (failedAgain) return failedAgain;
	}
	return undefined;
}

/**
 * The turns left out right after `messages[index]`, and whether they go back into the request history there. An
 * assistant turn next means a retry dropped them before it asked again; anything else the model gets after them was
 * or is sent with them. `open` while no message settles that, so one appended later may.
 */
export function leftOutTurnsAt(
	messages: readonly AgentMessage[],
	index: number,
): { turns: readonly LeftOutTurn[]; back: boolean; open: boolean } | undefined {
	const turns = getLeftOutTurns(messages[index]);
	if (!turns?.length) return undefined;
	const next = messageAfterLeftOutTurns(messages, index);
	if (next) return { turns, back: next.role !== "assistant", open: false };
	return { turns, back: messages.some((message, at) => at > index && !isOutsideConversation(message)), open: true };
}

/**
 * `messages` with the left-out turns a request sends in their places, and no message carrying any. Runs before
 * extension `context` hooks: a hook that clones its messages would lose the symbol, and one that appends messages
 * would make a turn at the end look continued.
 */
export function restoreLeftOutTurns(messages: AgentMessage[]): AgentMessage[] {
	if (!messages.some(message => getLeftOutTurns(message) !== undefined)) return messages;
	const restored: AgentMessage[] = [];
	for (let index = 0; index < messages.length; index++) {
		restored.push(withoutLeftOutTurns(messages[index]));
		const leftOut = leftOutTurnsAt(messages, index);
		if (leftOut?.back) restored.push(...leftOut.turns);
	}
	return restored;
}

/**
 * `messages` with every left-out turn in its place, also one at the end, as the context held them before a rebuild.
 * Any rebuild of a running session (a tool result pruned, a compaction, a model switch) can make the message before a
 * turn carry it, so whoever looks a failed turn up in the live context looks here.
 */
export function expandLeftOutTurns(messages: readonly AgentMessage[]): readonly AgentMessage[] {
	if (!messages.some(message => getLeftOutTurns(message)?.length)) return messages;
	return messages.flatMap(message => [message, ...(getLeftOutTurns(message) ?? [])]);
}

/**
 * The index in `messages` of the message at `target` of {@link expandLeftOutTurns}; undefined when that is one of the
 * carried turns.
 */
export function indexBeforeExpansion(messages: readonly AgentMessage[], target: number): number | undefined {
	let position = 0;
	for (let index = 0; index < messages.length && position <= target; index++) {
		if (position === target) return index;
		position += 1 + (getLeftOutTurns(messages[index])?.length ?? 0);
	}
	return undefined;
}

/** `turn` followed by the turns it carries itself: a failed turn left out after another one. */
export function withTurnsLeftOutAfter(turn: LeftOutTurn): LeftOutTurn[] {
	const after = getLeftOutTurns(turn);
	return after === undefined ? [turn] : [withoutLeftOutTurns(turn), ...after];
}

/** The end of the turn at `turns[start]`: the assistant turn and the tool results right after it that pair its calls. */
function leftOutTurnEnd(turns: readonly LeftOutTurn[], start: number): number {
	const turn = turns[start];
	let end = start + 1;
	if (turn.role !== "assistant") return end;
	const callIds = new Set(turn.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
	while (end < turns.length) {
		const result = turns[end];
		if (result.role !== "toolResult" || !callIds.has(result.toolCallId)) break;
		end++;
	}
	return end;
}

/**
 * `turns`, left out in this order after one message with `next` the message after them, without each one that another
 * assistant turn follows: that one answered a retry, which had dropped the turn, so no later request sent it.
 */
export function turnsHeldBefore(turns: readonly LeftOutTurn[], next: AgentMessage | undefined): LeftOutTurn[] {
	const held: LeftOutTurn[] = [];
	for (let start = 0, end = 0; start < turns.length; start = end) {
		end = leftOutTurnEnd(turns, start);
		const follower = end < turns.length ? turns[end] : next;
		if (turns[start].role === "assistant" && follower?.role === "assistant") continue;
		held.push(...turns.slice(start, end));
	}
	return held;
}

/**
 * `messages` without the failed turn `turn` and the results of its calls, whether the turn stands there or a message
 * carries it; `messages` itself when neither does. Every other failed turn stays.
 */
export function withoutFailedTurn(messages: AgentMessage[], turn: AssistantMessage): AgentMessage[] {
	const at = messages.indexOf(turn);
	if (at >= 0) {
		const callIds = new Set(turn.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
		return messages.filter(
			(message, index) =>
				index < at || (index > at && (message.role !== "toolResult" || !callIds.has(message.toolCallId))),
		);
	}
	const carried = findCarried(messages, turn);
	if (!carried) return messages;
	const { carrier, turns, start, end } = carried;
	return messages.with(carrier, withLeftOutTurns(messages[carrier], [...turns.slice(0, start), ...turns.slice(end)]));
}

/** `messages` with the carried failed turn `turn` and its results back in their place; `messages` itself for any other. */
export function withFailedTurnInPlace(messages: AgentMessage[], turn: AssistantMessage): AgentMessage[] {
	const carried = findCarried(messages, turn);
	if (!carried) return messages;
	const { carrier, turns, start, end } = carried;
	return messages.toSpliced(
		carrier,
		1,
		withLeftOutTurns(messages[carrier], turns.slice(0, start)),
		...turns.slice(start, end - 1),
		withLeftOutTurns(turns[end - 1], turns.slice(end)),
	);
}

/** Where a message carries `turn`: the index of that message, its turns, and the range `turn` and its results take there. */
function findCarried(
	messages: readonly AgentMessage[],
	turn: AssistantMessage,
): { carrier: number; turns: readonly LeftOutTurn[]; start: number; end: number } | undefined {
	const carrier = messages.findIndex(message => getLeftOutTurns(message)?.includes(turn));
	if (carrier < 0) return undefined;
	const turns = getLeftOutTurns(messages[carrier]) ?? [];
	const start = turns.indexOf(turn);
	return { carrier, turns, start, end: leftOutTurnEnd(turns, start) };
}
