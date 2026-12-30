/**
 * The provider boundary: the one place that makes a {@link ProviderContext}. Every provider request is built from the
 * context this module builds: each message new from the fields {@link PROVIDER_MESSAGE_FIELDS} lists for its role and
 * the marks {@link PROVIDER_MESSAGE_MARKS} lists, each content block new from the fields {@link PROVIDER_BLOCK_FIELDS}
 * lists for its type and the marks {@link PROVIDER_BLOCK_MARKS} lists, each tool new from the fields
 * {@link PROVIDER_TOOL_FIELDS} lists, and the context from the keys {@link PROVIDER_CONTEXT_FIELDS} lists.
 */
import {
	type Api,
	type Context,
	type Message,
	type Model,
	PROVIDER_BLOCK_FIELDS,
	PROVIDER_CONTEXT_FIELDS,
	PROVIDER_MESSAGE_FIELDS,
	PROVIDER_TOOL_FIELDS,
	type ProviderContext,
	type ProviderMessage,
	type Tool,
} from "./types";
import {
	kCarriedReasoning,
	kCursorExecResolved,
	kDemotedThinking,
	kPerCallContextMessage,
	kReplyLeftOut,
	kToolCallIncomplete,
} from "./utils/block-symbols";
import { staleCursorRecordTurns } from "./providers/cursor/turn-digest";

const FIELDS_BY_ROLE: ReadonlyMap<string, readonly string[]> = new Map(Object.entries(PROVIDER_MESSAGE_FIELDS));
const FIELDS_BY_BLOCK_TYPE: ReadonlyMap<string, readonly string[]> = new Map(Object.entries(PROVIDER_BLOCK_FIELDS));

/**
 * The symbol-keyed marks a provider reads on a message, each `true` or absent: Anthropic keeps cache breakpoints and
 * its thread mode off a message made for one call (`isPerCallContextMessage`) and places request controls by the mark
 * of a reply left out (`isReplyLeftOut`). JSON and structured clones drop symbol keys, so no wire carries one. Every
 * other symbol-keyed carrier stays out, the turns a rebuild left out (`kLeftOutTurns`) among them.
 */
export const PROVIDER_MESSAGE_MARKS: readonly symbol[] = [kPerCallContextMessage, kReplyLeftOut];

/**
 * The symbol-keyed marks a provider reads on a content block when it replays a turn (an incomplete tool call, a Cursor
 * exec already resolved, demoted or carried reasoning). No wire carries a symbol key. Streaming state (the partial
 * JSON and its parse cursors) stays out.
 */
export const PROVIDER_BLOCK_MARKS: readonly symbol[] = [
	kToolCallIncomplete,
	kCursorExecResolved,
	kDemotedThinking,
	kCarriedReasoning,
];

/** A role no provider knows still keeps what every role has; no other field of it reaches a provider. */
const UNKNOWN_ROLE_FIELDS = ["role", "content", "timestamp"] as const;

/** A block type no provider knows keeps only its type. */
const UNKNOWN_BLOCK_FIELDS = ["type"] as const;

/**
 * The credential store row id each projected assistant turn was minted with, kept beside the projected message and
 * never on it, so no request, JSON body or custom api gets it.
 */
const turnCredentials = new WeakMap<object, number>();

/**
 * The credential store row id `turn` was minted with: its own `credentialId`, or the one the projection kept beside a
 * projected turn. `transformMessages` drops reasoning another credential signed by it, also when a custom api hands
 * its projected context to a builtin provider.
 */
export function providerTurnCredentialId(turn: object): number | undefined {
	const own: unknown = Reflect.get(turn, "credentialId");
	return typeof own === "number" ? own : turnCredentials.get(turn);
}

/**
 * Keeps beside `copy` the credential id the projection kept beside `turn`, for code between the projection and a
 * provider's converters that copies a projected turn (the glyph codec, which encodes its text): the copy still answers
 * {@link providerTurnCredentialId}, so reasoning another credential signed is still dropped from it.
 */
export function keepProviderTurnCredential(turn: object, copy: object): void {
	const credentialId = turnCredentials.get(turn);
	if (credentialId !== undefined) turnCredentials.set(copy, credentialId);
}

/** `tool` built new from the fields {@link PROVIDER_TOOL_FIELDS} lists. */
function toProviderTool(tool: unknown): unknown {
	if (typeof tool !== "object" || tool === null) return tool;
	const built: Record<string, unknown> = {};
	for (const field of PROVIDER_TOOL_FIELDS) {
		const value: unknown = Reflect.get(tool, field);
		if (value !== undefined) built[field] = value;
	}
	return built satisfies Partial<Record<keyof Tool, unknown>>;
}

/** A tool result's `details` as a provider of `model` reads them; see {@link PROVIDER_MESSAGE_FIELDS}. */
function providerToolResultDetails(details: unknown, model: Model<Api>): unknown {
	if (model.api === "cursor-agent") return details;
	if (typeof details !== "object" || details === null) return undefined;
	if (Reflect.get(details, "__synthetic") !== true) return undefined;
	return { __synthetic: true, executed: Reflect.get(details, "executed") };
}

/** `block` built new from its type's allowlisted fields and the block marks it carries. */
function toProviderBlock(block: unknown): unknown {
	if (typeof block !== "object" || block === null) return block;
	const type: unknown = Reflect.get(block, "type");
	const fields = (typeof type === "string" ? FIELDS_BY_BLOCK_TYPE.get(type) : undefined) ?? UNKNOWN_BLOCK_FIELDS;
	const built: Record<PropertyKey, unknown> = {};
	for (const field of fields) {
		const value: unknown = Reflect.get(block, field);
		if (value !== undefined) built[field] = value;
	}
	for (const mark of PROVIDER_BLOCK_MARKS) {
		const value: unknown = Reflect.get(block, mark);
		if (value !== undefined) built[mark] = value;
	}
	return built;
}

/** `message` built new from its role's allowlisted fields, for a request to `model`. */
function toProviderMessage(message: Message | ProviderMessage, model: Model<Api>): ProviderMessage {
	const built: Record<PropertyKey, unknown> = {};
	for (const field of FIELDS_BY_ROLE.get(message.role) ?? UNKNOWN_ROLE_FIELDS) {
		const value: unknown = Reflect.get(message, field);
		if (value !== undefined) built[field] = value;
	}
	if (Array.isArray(built.content)) built.content = built.content.map(toProviderBlock);
	for (const mark of PROVIDER_MESSAGE_MARKS) {
		if (Reflect.get(message, mark) === true) built[mark] = true;
	}
	if (message.role === "toolResult") {
		const details = providerToolResultDetails(message.details, model);
		if (details !== undefined) built.details = details;
	}
	if (message.role === "assistant") {
		const credentialId = providerTurnCredentialId(message);
		if (credentialId !== undefined) turnCredentials.set(built, credentialId);
	}
	// The one cast to a provider message: `built` holds only fields the allowlist names for its role.
	return built as unknown as ProviderMessage;
}

/**
 * `context` as a provider of `model` receives it: a new context with only the keys {@link PROVIDER_CONTEXT_FIELDS}
 * lists, whose messages are each built new from the fields {@link PROVIDER_MESSAGE_FIELDS} lists for their role, whose
 * content blocks are each built new from the fields {@link PROVIDER_BLOCK_FIELDS} lists for their type and whose tools
 * (`tools`, `inactiveTools`) are each built new from the fields {@link PROVIDER_TOOL_FIELDS} lists, so no local field,
 * unknown field or other symbol-keyed carrier of the context, a message, a block or a tool reaches a provider. An
 * assistant's `credentialId` stays beside its projected turn ({@link providerTurnCredentialId}). A Cursor turn's server
 * records (`providerPayload` of type `cursorHistory`) stay out once the turn no longer matches the digest they were
 * written with (the host edited its question, a result was pruned): they speak about the turn as it was. The caller's
 * context, array, messages, blocks and tools are left as they are, and a message the caller adds later is not in it.
 * Projecting a projected context again gives the same fields.
 *
 * `stream`, `streamSimple` and the agent's `streamProxy` call it on entry; every builtin provider, the pi-native client
 * and the browser proxy call it again before they build or serialize a request, so a value cast to
 * {@link ProviderContext} or changed after the projection still loses every local field there.
 */
export function toProviderContext<TApi extends Api>(
	context: Context | ProviderContext,
	model: Model<TApi>,
): ProviderContext {
	const source: readonly (Message | ProviderMessage)[] = context.messages;
	const built: Record<PropertyKey, unknown> = {};
	for (const field of PROVIDER_CONTEXT_FIELDS) {
		const value: unknown = Reflect.get(context, field);
		if (value === undefined) continue;
		const holdsTools = (field === "tools" || field === "inactiveTools") && Array.isArray(value);
		built[field] = holdsTools ? value.map(toProviderTool) : value;
	}
	const messages = source.map(message => toProviderMessage(message, model as Model<Api>));
	// The digest reads only roles, content and tool results, which a provider message has as a message does.
	for (const index of staleCursorRecordTurns(source as readonly Message[])) {
		Reflect.deleteProperty(messages[index]!, "providerPayload");
	}
	built.messages = messages;
	// The one cast to the provider-only context: it holds only allowlisted keys, and each message was just built.
	return built as unknown as ProviderContext;
}

/**
 * `context` as a builtin provider's converters read it: projected again for `model`, then copied into a mutable
 * {@link Context} that the provider owns. Each builtin provider's entry calls it first.
 */
export function providerRequestContext<TApi extends Api>(context: ProviderContext, model: Model<TApi>): Context {
	const projected = toProviderContext(context, model);
	return { ...projected, messages: [...projected.messages] };
}
