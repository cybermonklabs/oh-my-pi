/**
 * The provider boundary: the one place that makes a {@link ProviderContext}. Every provider request is built from the
 * messages this module builds, each new, from the fields {@link PROVIDER_MESSAGE_FIELDS} lists for its role and the
 * marks {@link PROVIDER_MESSAGE_MARKS} lists.
 */
import {
	type Api,
	type Context,
	type Message,
	type Model,
	PROVIDER_MESSAGE_FIELDS,
	type ProviderContext,
	type ProviderMessage,
} from "./types";
import { kPerCallContextMessage, kReplyLeftOut } from "./utils/block-symbols";

const FIELDS_BY_ROLE: ReadonlyMap<string, readonly string[]> = new Map(Object.entries(PROVIDER_MESSAGE_FIELDS));

/**
 * The symbol-keyed marks a provider reads on a message, each `true` or absent: Anthropic keeps cache breakpoints and
 * its thread mode off a message made for one call (`isPerCallContextMessage`) and places request controls by the mark
 * of a reply left out (`isReplyLeftOut`). JSON and structured clones drop symbol keys, so no wire carries one. Every
 * other symbol-keyed carrier stays out, the turns a rebuild left out (`kLeftOutTurns`) among them.
 */
export const PROVIDER_MESSAGE_MARKS: readonly symbol[] = [kPerCallContextMessage, kReplyLeftOut];

/** A role no provider knows still keeps what every role has; no other field of it reaches a provider. */
const UNKNOWN_ROLE_FIELDS = ["role", "content", "timestamp"] as const;

/** A tool result's `details` as a provider of `model` reads them; see {@link PROVIDER_MESSAGE_FIELDS}. */
function providerToolResultDetails(details: unknown, model: Model<Api>): unknown {
	if (model.api === "cursor-agent") return details;
	if (typeof details !== "object" || details === null) return undefined;
	if (Reflect.get(details, "__synthetic") !== true) return undefined;
	return { __synthetic: true, executed: Reflect.get(details, "executed") };
}

/** `message` built new from its role's allowlisted fields, for a request to `model`. */
function toProviderMessage(message: Message | ProviderMessage, model: Model<Api>): ProviderMessage {
	const built: Record<PropertyKey, unknown> = {};
	for (const field of FIELDS_BY_ROLE.get(message.role) ?? UNKNOWN_ROLE_FIELDS) {
		const value: unknown = Reflect.get(message, field);
		if (value !== undefined) built[field] = value;
	}
	for (const mark of PROVIDER_MESSAGE_MARKS) {
		if (Reflect.get(message, mark) === true) built[mark] = true;
	}
	if (message.role === "toolResult") {
		const details = providerToolResultDetails(message.details, model);
		if (details !== undefined) built.details = details;
	}
	if (message.role === "assistant" && model.transport !== "pi-native" && message.credentialId !== undefined) {
		built.credentialId = message.credentialId;
	}
	// The one cast to a provider message: `built` holds only fields the allowlist names for its role.
	return built as unknown as ProviderMessage;
}

/**
 * `context` as a provider of `model` receives it: a new context whose messages are each built new from the fields
 * {@link PROVIDER_MESSAGE_FIELDS} lists for its role and the marks {@link PROVIDER_MESSAGE_MARKS} lists, so no local
 * field, unknown field or other symbol-keyed carrier reaches a provider. The caller's context, array and messages are
 * left as they are, and a message the caller adds later is not in it. Content blocks are shared, not copied. Projecting
 * a projected context again gives the same fields.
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
	const messages: readonly ProviderMessage[] = source.map(message => toProviderMessage(message, model as Model<Api>));
	// The one cast to the provider-only context: each of its messages was just built above.
	return { ...context, messages } as ProviderContext;
}

/**
 * `context` as a builtin provider's converters read it: projected again for `model`, then copied into a mutable
 * {@link Context} that the provider owns. Each builtin provider's entry calls it first.
 */
export function providerRequestContext<TApi extends Api>(context: ProviderContext, model: Model<TApi>): Context {
	const projected = toProviderContext(context, model);
	return { ...projected, messages: [...projected.messages] };
}
