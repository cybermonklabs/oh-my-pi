/**
 * The send point of `packages/coding-agent/src`: the one module that puts a request on a provider's wire.
 *
 * Every send takes a ticket ({@link SendTicket}) as a required parameter. A request that carries conversation text
 * takes the ticket the session's request builder issued for it (`AgentSession.#requestConversation`; code outside the
 * session reaches it through `AgentSession.requestSend`). A request that carries none takes {@link noConversation}
 * with its key in `NO_CONVERSATION_REQUESTS` (`session-request-census.ts`), which names the one file that sends it and
 * why no conversation text is in it.
 *
 * The ticket is checked as the last step before bytes leave ({@link sendHold}): a dispatch hold composed inside the
 * `/pause` gate, whose probe the transport reads in the synchronous step that sends, after every payload hook
 * (Anthropic's `onPayload` included) and after every await. The hold says so (`DispatchHold.requiresWireRead`), and a
 * transport that cannot read it there refuses the request. The session that issued the ticket checks it
 * ({@link SessionSender}): a ticket that no longer binds the conversation the session publishes is refused with
 * {@link StaleRequestError}, nothing is sent, and the send fails with that error ({@link sendStream},
 * {@link sendComplete}), so its caller can build once more from the committed conversation.
 */
import { type AgentMessage, agentPauseGate, type StreamFn } from "@oh-my-pi/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type Context,
	chatTextBackend,
	completeSimple,
	complete as completeRequest,
	createNativeJudge,
	type DispatchHold,
	downloadOpenRouterVideo,
	downloadVideo,
	embed,
	embedOpenAI,
	type FetchImpl,
	generateAntigravityImage,
	generateFactoryDroidImage,
	generateGoogleImage,
	generateHostedImage,
	generateImage,
	generateOpenAIImage,
	generateOpenRouterImage,
	type ImageGenerationOptions,
	type ImageGenerationRequest,
	type ImageGenerationResult,
	type JudgeOptions,
	type Model,
	NativeJudge,
	pollOpenRouterVideo,
	pollVideo,
	postSpeechRequest,
	rerank,
	rerankOpenRouter,
	type SimpleStreamOptions,
	type SpeechOptions,
	type SpeechRequest,
	type SpeechResult,
	stream as streamRequest,
	streamSimple,
	submitOpenRouterVideo,
	submitVideo,
	synthesizeOpenAiSpeech,
	synthesizeSpeech,
	synthesizeXaiSpeech,
	type TextBackend,
	type TranscriptionOptions,
	type TranscriptionRequest,
	type TranscriptionResult,
	transcribeAudio,
	transcribeOpenAI,
} from "@oh-my-pi/pi-ai";
import {
	type AuthGatewayBootOptions,
	type AuthGatewayRouteOptions,
	type AuthGatewayRouter,
	type AuthGatewayServerHandle,
	createAuthGatewayRouter,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import type { AnthropicOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	assertModelCallAllowed,
	guardedRequestUrl,
	guardModelCall,
	guardModelRequest,
} from "@oh-my-pi/pi-ai/model-call-guard";
import { type ConnectionPrewarmOptions, prewarmModelConnection } from "@oh-my-pi/pi-ai/providers/connection-prewarm";
import type { prewarmOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { isRedirectedOpenAIModel, withOpenAIVendorBaseUrl } from "@oh-my-pi/pi-ai/providers/openai-vendor-model";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { vendorRequestFetch } from "@oh-my-pi/pi-catalog/compat/vendor-base-url";
import {
	NO_CONVERSATION_REQUESTS,
	type NoConversationRequest,
	SESSION_REQUEST_PATHS,
	type SessionRequestBinding,
	SessionRequestCensus,
	SessionRequestCensusError,
	type SessionRequestPath,
	type SessionRequestTicket,
	StaleRequestError,
} from "./session-request-census";

/** The ticket of a request that carries no conversation text ({@link noConversation}). */
export interface NoConversationTicket {
	readonly kind: "no-conversation";
	readonly reason: NoConversationRequest;
}

/** What every send of this module takes: the request builder's ticket, or a named no-conversation ticket. */
export type SendTicket = SessionRequestTicket | NoConversationTicket;

/** A completion transport with a ticket bound in: the `completeImpl` of compaction, branch summaries and handoffs. */
export type CompleteImpl = <TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions & { onAttempt?: (message: AssistantMessage) => void },
) => Promise<AssistantMessage>;

/**
 * One request of a session path, built from the conversation the session publishes, with the session's sender bound to
 * its ticket: what code outside the session gets from `AgentSession.requestSend`. The ticket binds that conversation,
 * so every send with it is refused once a transition commits after it; `AgentSession.sendFromCommitted` builds again
 * once then.
 */
export interface SessionSend {
	readonly path: SessionRequestPath;
	/** The messages the request builder built the request from. */
	readonly messages: readonly AgentMessage[];
	readonly ticket: SessionRequestTicket;
	/** The session's side stream with this ticket: its cooldowns, `/pause`, concurrency caps and cost gate apply. */
	readonly streamFn: StreamFn;
	/** {@link streamFn} as a completion transport; a refused send rejects with the refusal. */
	readonly completeImpl: CompleteImpl;
	/** The ticket's hold for a transport the session does not call itself (a judge): {@link sendHold}. */
	hold(signal?: AbortSignal | null, next?: DispatchHold): DispatchHold;
	/** The latest stale refusal a send with this ticket met. */
	refusal(): StaleRequestError | undefined;
}

const noConversationTickets = new Map<NoConversationRequest, NoConversationTicket>();
const mintedNoConversation = new WeakSet<object>();

/**
 * The ticket of the request `reason` names in `NO_CONVERSATION_REQUESTS`: one that carries no conversation text. Its
 * key must be a string literal, used once, in the file its entry names (lint rule `omp/provider-send`).
 */
export function noConversation(reason: NoConversationRequest): NoConversationTicket {
	if (!Object.hasOwn(NO_CONVERSATION_REQUESTS, reason)) {
		throw new SessionRequestCensusError(
			`No request named "${String(reason)}" is listed in NO_CONVERSATION_REQUESTS, so nothing says it carries no conversation text.`,
		);
	}
	let ticket = noConversationTickets.get(reason);
	if (!ticket) {
		ticket = Object.freeze({ kind: "no-conversation", reason });
		mintedNoConversation.add(ticket);
		noConversationTickets.set(reason, ticket);
	}
	return ticket;
}

/** The session that issued each request-builder ticket: its sender checks the ticket at the send. */
const issuers = new WeakMap<object, SessionSender>();

/**
 * One session's sender: it issues the request builder's tickets and checks each at the send. `check` is the session's
 * reading of a ticket's binding against the conversation it publishes now; it throws {@link StaleRequestError} when the
 * two differ, and must change nothing (it runs inside a transport's probe).
 */
export class SessionSender {
	readonly #census = new SessionRequestCensus();
	readonly #check: (ticket: SessionRequestTicket) => void;
	readonly #refusals = new WeakMap<SessionRequestTicket, StaleRequestError>();

	constructor(check: (ticket: SessionRequestTicket) => void) {
		this.#check = check;
	}

	/** A ticket for one request of `path`, built from the conversation `binding` names. Only the request builder calls it. */
	issue(path: SessionRequestPath, binding: SessionRequestBinding): SessionRequestTicket {
		const ticket = this.#census.issue(path, binding);
		issuers.set(ticket, this);
		return ticket;
	}

	/**
	 * The check of `ticket` at one send: it must be one this sender issued, and it must still bind the conversation the
	 * session publishes. Throws {@link SessionRequestCensusError} or {@link StaleRequestError}; nothing is sent then.
	 */
	admit(ticket: unknown, call: string): SessionRequestTicket {
		const admitted = this.#census.admit(ticket, call);
		try {
			this.#check(admitted);
		} catch (error) {
			if (error instanceof StaleRequestError) this.#refusals.set(admitted, error);
			throw error;
		}
		return admitted;
	}

	/** The latest stale refusal a send with `ticket` met. */
	refusalOf(ticket: SessionRequestTicket): StaleRequestError | undefined {
		return this.#refusals.get(ticket);
	}
}

/** What a send's label reads as in a refusal: the path's request, or the no-conversation request. */
function describeTicket(ticket: SendTicket): string {
	if ("kind" in ticket) return `The no-conversation request "${ticket.reason}"`;
	return `A "${ticket.path}" request (${SESSION_REQUEST_PATHS[ticket.path].sends})`;
}

/** The check of `ticket` at the send: throws when it may not go out. */
function checkTicket(ticket: SendTicket): void {
	if (mintedNoConversation.has(ticket)) return;
	const issuer = issuers.get(ticket);
	if (!issuer) {
		throw new SessionRequestCensusError(
			`A provider request reached the send point with a ticket neither the session's request builder nor noConversation() issued, so nothing checked what it sends. Known request paths: ${Object.keys(SESSION_REQUEST_PATHS).join(", ")}.`,
		);
	}
	issuer.admit(ticket, describeTicket(ticket));
}

/** The latest stale refusal a send with `ticket` met: a caller that lost the send's own error (a judge chain) reads it. */
export function refusalOf(ticket: SendTicket): StaleRequestError | undefined {
	if (mintedNoConversation.has(ticket)) return undefined;
	return issuers.get(ticket)?.refusalOf(ticket as SessionRequestTicket);
}

/**
 * The ticket's check as a dispatch hold, composed inside the `/pause` gate: the gate parks the request first, then
 * `next` (the caller's own hold) answers, then the ticket is checked; a gate that closes again sends the request back
 * to wait, and the ticket is checked again after it. Its probe reads the gate, `signal`, `next`'s probe and the
 * ticket's check, and the transport reads it in the synchronous step that sends, after every payload hook: a check
 * that throws there fails the attempt with nothing sent. `onRefusal` hears of each refusal the check throws.
 */
function ticketHold(
	ticket: SendTicket,
	signal: AbortSignal | null | undefined,
	next: DispatchHold | undefined,
	onRefusal: ((error: unknown) => void) | undefined,
): DispatchHold {
	const check = (): void => {
		try {
			checkTicket(ticket);
		} catch (error) {
			onRefusal?.(error);
			throw error;
		}
	};
	const inner: DispatchHold = () => {
		const pending = next?.();
		if (!pending) return check();
		return Promise.resolve(pending).then(check);
	};
	inner.isClosed = () => {
		if (next?.isClosed?.() === true) return true;
		check();
		return false;
	};
	const hold = agentPauseGate.dispatchHold(signal ?? undefined, inner);
	if (next?.onDispatch) {
		const onDispatch = next.onDispatch;
		hold.onDispatch = () => onDispatch.call(next);
	}
	if (next?.onWireRequest) hold.onWireRequest = next.onWireRequest;
	hold.requiresWireRead = true;
	return hold;
}

/**
 * The dispatch hold that checks `ticket` as the last step before bytes leave, inside the `/pause` gate, for a
 * transport this module does not call itself (a judge, a compaction's own requests). `signal` ends its wait; `next`,
 * the caller's own hold, answers before the ticket is checked.
 */
export function sendHold(ticket: SendTicket, signal?: AbortSignal | null, next?: DispatchHold): DispatchHold {
	return ticketHold(ticket, signal, next, undefined);
}

/** One send's options with the ticket's hold in place, and the stale refusal its check met, if any. */
interface TicketedSend {
	readonly options: SimpleStreamOptions;
	refusal: unknown;
}

function beginSend(ticket: SendTicket, options: SimpleStreamOptions | undefined): TicketedSend {
	// A refusal ends the request: the provider's own retry loop would otherwise ask the hold again, and back off,
	// for a request that can never go out.
	const stop = new AbortController();
	const send: { options: SimpleStreamOptions; refusal: unknown } = {
		options: {},
		refusal: undefined,
	};
	const hold = ticketHold(ticket, options?.signal, options?.beforeDispatch, error => {
		if (send.refusal !== undefined) return;
		send.refusal = error;
		// Not in the probe's own step: the probe must change nothing while the transport reads it.
		queueMicrotask(() => stop.abort(error));
	});
	send.options = {
		...withoutCarriedTicket(options),
		signal: options?.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal,
		beforeDispatch: hold,
	};
	return send;
}

/**
 * `inner`'s events, ending on the send's refusal when its check refused: the stream fails with that error (a
 * {@link StaleRequestError} names its cause), whatever failure the transport built from it.
 */
function endingOnRefusal(inner: AssistantMessageEventStream, send: TicketedSend): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	outer.forwardLocalWorkFrom(inner);
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "error" && send.refusal !== undefined) {
					outer.fail(send.refusal);
					return;
				}
				outer.push(event);
				if (event.type === "done" || event.type === "error") return;
			}
			const result = await inner.result();
			if (send.refusal !== undefined && result.stopReason !== "stop") outer.fail(send.refusal);
			else outer.end(result);
		} catch (error) {
			outer.fail(send.refusal ?? error);
		} finally {
			outer.forwardLocalWorkFrom(undefined);
		}
	})();
	return outer;
}

/** Stream one request to `model`, checking `ticket` as the last step before it leaves ({@link sendHold}). */
export function sendStream<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	ticket: SendTicket,
): AssistantMessageEventStream {
	const send = beginSend(ticket, options);
	let inner: AssistantMessageEventStream;
	try {
		inner = streamSimple(model, context, send.options);
	} catch (error) {
		throw send.refusal ?? error;
	}
	return endingOnRefusal(inner, send);
}

/**
 * Complete one request to `model`, checking `ticket` as the last step before it leaves ({@link sendHold}). A refused
 * send rejects with the refusal instead of returning a failed reply.
 */
export async function sendComplete<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: (SimpleStreamOptions & { onAttempt?: (message: AssistantMessage) => void }) | undefined,
	ticket: SendTicket,
): Promise<AssistantMessage> {
	const send = beginSend(ticket, options);
	let reply: AssistantMessage;
	try {
		reply = await completeSimple(model, context, {
			...send.options,
			...(options?.onAttempt ? { onAttempt: options.onAttempt } : {}),
		});
	} catch (error) {
		throw send.refusal ?? error;
	}
	if (send.refusal !== undefined && reply.stopReason !== "stop") throw send.refusal;
	return reply;
}

/** A stream function that sends every request with `ticket` ({@link sendStream}). */
export function ticketedStreamFn(ticket: SendTicket): StreamFn {
	return (model, context, options) => sendStream(model, context, options, ticket);
}

/** A completion transport that sends every request with `ticket` ({@link sendComplete}). */
export function ticketedCompleteImpl(ticket: SendTicket): CompleteImpl {
	return (model, context, options) => sendComplete(model, context, options, ticket);
}

/** A judgment call's `options` with `ticket` checked as the last step before each of its requests leaves. */
function withTicketHold<Options extends JudgeOptions>(ticket: SendTicket, options: Options | undefined): Options {
	return { ...options, beforeDispatch: sendHold(ticket, options?.signal, options?.beforeDispatch) } as Options;
}

/** The members of a native judge (`createNativeJudge`) the judge role chain reads. */
export type TicketedNativeJudge = Pick<
	NativeJudge,
	"label" | "supportsImages" | "api" | "provider" | "model" | "effectiveImageDetail" | "judge"
>;

/**
 * A native judge of `model` (`createNativeJudge`) whose every request carries `ticket` to the send point: each call's
 * options get the ticket's hold ({@link sendHold}), after the caller's own hold.
 */
export function nativeJudgeTransport(
	model: Model,
	connection: Parameters<typeof createNativeJudge>[1],
	ticket: SendTicket,
): TicketedNativeJudge {
	const judge = createNativeJudge(model, connection);
	return {
		label: judge.label,
		...(judge.supportsImages === undefined ? {} : { supportsImages: judge.supportsImages }),
		api: judge.api,
		provider: judge.provider,
		model: judge.model,
		effectiveImageDetail: detail => judge.effectiveImageDetail(detail),
		judge: (request, options) => judge.judge(request, withTicketHold(ticket, options)),
	};
}

/**
 * A prompted judgment backend of `model` (`chatTextBackend`) whose every completion carries `ticket` to the send
 * point, after the caller's own hold.
 */
export function chatJudgeTransport(
	model: Model,
	options: Parameters<typeof chatTextBackend>[1],
	ticket: SendTicket,
): TextBackend {
	const backend = chatTextBackend(model, options);
	return { ...backend, complete: (prompt, judge) => backend.complete(prompt, withTicketHold(ticket, judge)) };
}

/**
 * Open a Codex Responses connection ahead of the first request, checking `ticket` before each request the prewarm
 * sends, after `options.beforeDispatch` answers ({@link sendHold}).
 */
export async function sendCodexPrewarm(
	model: Parameters<typeof prewarmOpenAICodexResponses>[0],
	options: NonNullable<Parameters<typeof prewarmOpenAICodexResponses>[1]>,
	ticket: SendTicket,
): Promise<void> {
	// Not a static import: pi-ai loads each provider's transport on first use (`register-builtins.ts`), and a static
	// import here would load Codex's on every session start.
	const { prewarmOpenAICodexResponses } = await import("@oh-my-pi/pi-ai/providers/openai-codex-responses");
	await prewarmOpenAICodexResponses(model, {
		...options,
		beforeDispatch: sendHold(ticket, options.signal, options.beforeDispatch),
	});
}

/** The key of a ticket carried in a stream's options through wrappers built once per session; never sent. */
const CARRIED_TICKET = Symbol("send-ticket");

type CarryingOptions = SimpleStreamOptions & { [CARRIED_TICKET]?: SendTicket };

/**
 * `options` carrying `ticket` through stream wrappers a session builds once (settings, concurrency, cost gate) to
 * {@link carriedTicketStreamFn}, which sends with it.
 */
export function carrySendTicket(options: SimpleStreamOptions | undefined, ticket: SendTicket): SimpleStreamOptions {
	return { ...options, [CARRIED_TICKET]: ticket } as CarryingOptions;
}

function withoutCarriedTicket(options: SimpleStreamOptions | undefined): SimpleStreamOptions {
	if (!options || !(CARRIED_TICKET in options)) return { ...options };
	const { [CARRIED_TICKET]: _ticket, ...rest } = options as CarryingOptions;
	return rest;
}

/**
 * The stream function at the end of a session's wrapper chain: it sends with the ticket its options carry
 * ({@link carrySendTicket}), and refuses a request that carries none, before anything is sent.
 */
export const carriedTicketStreamFn: StreamFn = (model, context, options) => {
	const ticket = (options as CarryingOptions | undefined)?.[CARRIED_TICKET];
	if (!ticket) {
		throw new SessionRequestCensusError(
			`A request to ${model.provider}/${model.id} reached the session's stream without a ticket, so nothing checked what it sends.`,
		);
	}
	return sendStream(model, context, options, ticket);
};

/** The ticket `options` carry ({@link carrySendTicket}), if any: for a step of the session's send that has no hold of its own (an upload of the request's images). */
export function carriedSendTicket(options: object | undefined): SendTicket | undefined {
	return (options as CarryingOptions | undefined)?.[CARRIED_TICKET];
}

// ---------------------------------------------------------------------------------------------------------------
// Sends with no request builder in front: transports other than chat (images, speech, transcription, prewarm),
// requests a caller builds by hand (web search, provider file uploads), and the hosts that forward an outside
// client's request (the auth gateway, legacy extension shims). Each takes its ticket as a required parameter, as
// sendStream and sendComplete do; the ticket's check runs where the request reaches the wire.
// ---------------------------------------------------------------------------------------------------------------

/**
 * `fetchImpl` with `ticket` checked as the last step of each call: the call waits out `/pause` ({@link sendHold}), and
 * the probe that reads the gate and the ticket runs in the same synchronous step as `fetchImpl`
 * ({@link dispatchWhenOpen}). For a POST to `model`, the model-call guards are read in that step too: a cooldown
 * recorded while the request was parked holds it, and the call rejects with `ModelCallRefusedError`. Any other method
 * (the GET of an image a generation already made) is no model call and reads no guard. A refused ticket fails the
 * call with the refusal, and nothing is sent.
 */
export function ticketedFetch(ticket: SendTicket, fetchImpl: FetchImpl = fetch, model?: Model<Api>): FetchImpl {
	return (input, init) => {
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		return dispatchWhenOpen(sendHold(ticket, signal ?? undefined), signal, () => {
			if (model && method === "POST") assertModelCallAllowed(model);
			return fetchImpl(input, init);
		});
	};
}

/** Generate an image with `model`; each request of the generation goes through {@link ticketedFetch}. */
export function sendImageGeneration(
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
	ticket: SendTicket,
): Promise<ImageGenerationResult> {
	return generateImage(model, request, { ...options, fetch: ticketedFetch(ticket, options.fetch, model) });
}

/** Synthesize speech with `model`; its request goes through {@link ticketedFetch}. */
export function sendSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
	ticket: SendTicket,
): Promise<SpeechResult> {
	return synthesizeSpeech(model, request, { ...options, fetch: ticketedFetch(ticket, options.fetch, model) });
}

/**
 * Transcribe audio with `model`; its request goes through {@link ticketedFetch}, as every model call through this
 * module waits out `/pause`: the request waits there, and the ticket is checked as the last step before it leaves.
 * No model is given to the fetch, so no model-call guard is read: `transcribeAudio` passes none, and a cooldown of
 * the transcription model does not keep a person from dictating.
 *
 * The ticket's fetch wraps the fetch an `OPENAI_BASE_URL` gateway needs: `transcribeOpenAI` adds the
 * `NODE_EXTRA_CA_CERTS` CA only to a fetch of its own (`vendorRequestFetch`), and a caller's fetch, which the ticket's
 * is to it, goes out as it is.
 */
export function sendTranscription(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
	ticket: SendTicket,
): Promise<TranscriptionResult> {
	const fetchImpl = vendorRequestFetch(options.fetch, isRedirectedOpenAIModel(withOpenAIVendorBaseUrl(model)));
	return transcribeAudio(model, request, { ...options, fetch: ticketedFetch(ticket, fetchImpl) });
}

/** A warm-up `HEAD` to `model`'s host. A refused ticket skips it at the last step, as `options.skipIf` does. */
export function sendConnectionPrewarm(
	model: Model<Api>,
	options: ConnectionPrewarmOptions | undefined,
	ticket: SendTicket,
): Promise<void> {
	const skipIf = options?.skipIf;
	return prewarmModelConnection(model, {
		...options,
		skipIf: () => {
			if (skipIf?.() === true) return true;
			try {
				checkTicket(ticket);
				return false;
			} catch {
				return true;
			}
		},
	});
}

/**
 * A request a caller builds by hand (a web search request): `request` gets the fetch to send with
 * ({@link ticketedFetch} over `fetchImpl`), and runs under the model-call guards of `model` (`guardModelRequest`).
 */
export function sendModelRequest<T>(
	model: Model<Api>,
	ticket: SendTicket,
	request: (fetchImpl: FetchImpl) => Promise<T>,
	fetchImpl?: FetchImpl,
): Promise<T> {
	return guardModelRequest(model, () => request(ticketedFetch(ticket, fetchImpl, model)));
}

/**
 * The URL of a `fetchWithRetry` request to `model`, read before every attempt: the ticket and the model-call guards
 * are checked there, so a refusal ends the request unretried. Send it with {@link ticketedFetch} (no model: the guards
 * are read here) so each attempt also waits out `/pause`.
 */
export function ticketedRequestUrl<U extends string | URL>(
	ticket: SendTicket,
	model: Model<Api>,
	url: U,
): (attempt: number) => U {
	const guarded = guardedRequestUrl(model, url);
	return attempt => {
		checkTicket(ticket);
		return guarded(attempt);
	};
}

/** `transportFetch` for `model` with `ticket`'s hold composed over `hold` (a caller's own hold, such as a budget). */
export function ticketedTransportFetch(ticket: SendTicket, model: Model<Api>, hold?: DispatchHold): FetchImpl {
	return transportFetch(model, undefined, sendHold(ticket, undefined, hold));
}

/** Stream one OpenAI Responses request with the provider's own options, under the model-call guards. */
export function sendOpenAIResponsesStream(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions,
	ticket: SendTicket,
): AssistantMessageEventStream {
	return guardModelCall(model, () =>
		streamOpenAIResponses(model, context, {
			...options,
			beforeDispatch: sendHold(ticket, options.signal, options.beforeDispatch),
		}),
	);
}

/** Stream one OpenAI Chat Completions request with the provider's own options, under the model-call guards. */
export function sendOpenAICompletionsStream(
	model: Model<"openai-completions">,
	context: Context,
	options: OpenAICompletionsOptions,
	ticket: SendTicket,
): AssistantMessageEventStream {
	return guardModelCall(model, () =>
		streamOpenAICompletions(model, context, {
			...options,
			beforeDispatch: sendHold(ticket, options.signal, options.beforeDispatch),
		}),
	);
}

/** Stream one Anthropic Messages request with the provider's own options, under the model-call guards. */
export function sendAnthropicStream(
	model: Model<"anthropic-messages">,
	context: Context,
	options: AnthropicOptions | undefined,
	ticket: SendTicket,
): AssistantMessageEventStream {
	return guardModelCall(model, () =>
		streamAnthropic(model, context, {
			...options,
			beforeDispatch: sendHold(ticket, options?.signal, options?.beforeDispatch),
		}),
	);
}

/** The auth gateway's HTTP server; every provider request its routes send goes through {@link ticketedFetch}. */
export function startTicketedAuthGateway(options: AuthGatewayBootOptions, ticket: SendTicket): AuthGatewayServerHandle {
	return startAuthGateway({ ...options, fetch: ticketedFetch(ticket, options.fetch) });
}

/** The auth gateway's routes without a listener (`omp auth-gateway stdio`), sending as {@link startTicketedAuthGateway}. */
export function createTicketedAuthGatewayRouter(
	options: AuthGatewayRouteOptions,
	ticket: SendTicket,
): AuthGatewayRouter {
	return createAuthGatewayRouter({ ...options, fetch: ticketedFetch(ticket, options.fetch) });
}

/** A function whose call checks `ticket` first. */
function checkedCall<Args extends unknown[], Result>(
	ticket: SendTicket,
	call: (...args: Args) => Result,
): (...args: Args) => Result {
	return (...args) => {
		checkTicket(ticket);
		return call(...args);
	};
}

/**
 * pi-ai's root send functions for a legacy extension (`extensibility/legacy-pi-ai-shim.ts`), each sending with
 * `ticket`. The chat functions go through {@link sendStream} and {@link sendComplete}; every other one checks the
 * ticket as it is called.
 */
export function legacyPiAiSends(ticket: SendTicket) {
	class TicketedNativeJudge extends NativeJudge {
		constructor(...args: ConstructorParameters<typeof NativeJudge>) {
			checkTicket(ticket);
			super(...args);
		}
	}
	return {
		NativeJudge: TicketedNativeJudge,
		chatTextBackend: checkedCall(ticket, chatTextBackend),
		complete: checkedCall(ticket, completeRequest),
		completeSimple: ((model, context, options) =>
			sendComplete(model, context, options, ticket)) as typeof completeSimple,
		createNativeJudge: checkedCall(ticket, createNativeJudge),
		downloadOpenRouterVideo: checkedCall(ticket, downloadOpenRouterVideo),
		downloadVideo: checkedCall(ticket, downloadVideo),
		embed: checkedCall(ticket, embed),
		embedOpenAI: checkedCall(ticket, embedOpenAI),
		generateAntigravityImage: checkedCall(ticket, generateAntigravityImage),
		generateFactoryDroidImage: checkedCall(ticket, generateFactoryDroidImage),
		generateGoogleImage: checkedCall(ticket, generateGoogleImage),
		generateHostedImage: checkedCall(ticket, generateHostedImage),
		generateImage: checkedCall(ticket, generateImage),
		generateOpenAIImage: checkedCall(ticket, generateOpenAIImage),
		generateOpenRouterImage: checkedCall(ticket, generateOpenRouterImage),
		pollOpenRouterVideo: checkedCall(ticket, pollOpenRouterVideo),
		pollVideo: checkedCall(ticket, pollVideo),
		postSpeechRequest: checkedCall(ticket, postSpeechRequest),
		rerank: checkedCall(ticket, rerank),
		rerankOpenRouter: checkedCall(ticket, rerankOpenRouter),
		stream: checkedCall(ticket, streamRequest),
		streamSimple: ((model, context, options) => sendStream(model, context, options, ticket)) as typeof streamSimple,
		submitOpenRouterVideo: checkedCall(ticket, submitOpenRouterVideo),
		submitVideo: checkedCall(ticket, submitVideo),
		synthesizeOpenAiSpeech: checkedCall(ticket, synthesizeOpenAiSpeech),
		synthesizeSpeech: checkedCall(ticket, synthesizeSpeech),
		synthesizeXaiSpeech: checkedCall(ticket, synthesizeXaiSpeech),
		transcribeAudio: checkedCall(ticket, transcribeAudio),
		transcribeOpenAI: checkedCall(ticket, transcribeOpenAI),
	};
}
