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
 *
 * Every send meets the same gates here, whoever makes it ({@link SendGates}): the ticket, the `/pause` hold, the
 * cooldown of the model it goes to (pi-ai's model-call guards), the provider's in-flight caps and the session tree's
 * cost gate. The cost gate is read as the send starts and again with the ticket in the step that sends, and the reply's
 * cost is added to it here; no caller checks or meters a send of this module on its own.
 */
import { AsyncLocalStorage } from "node:async_hooks";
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
	ModelCallRefusedError,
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
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	assertModelCallAllowed,
	currentModelCallScope,
	guardedRequestUrl,
	guardModelCall,
	guardModelRequest,
	requestMethod,
} from "@oh-my-pi/pi-ai/model-call-guard";
import { type ConnectionPrewarmOptions, prewarmModelConnection } from "@oh-my-pi/pi-ai/providers/connection-prewarm";
import type { prewarmOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { isRedirectedOpenAIModel, withOpenAIVendorBaseUrl } from "@oh-my-pi/pi-ai/providers/openai-vendor-model";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { acquireProviderInFlightPermit } from "@oh-my-pi/pi-ai/stream";
import { chatDispatchModel, dispatchWhenOpen, guardReadFollows } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { transportFetch, withTransportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { vendorRequestFetch } from "@oh-my-pi/pi-catalog/compat/vendor-base-url";
import { followingRedirects } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { getProviderSemaphore } from "../task/provider-concurrency";
import { CostCapError, type CostCapRefusal, type CostGateApi } from "./cost-gate";
import {
	NO_CONVERSATION_REQUESTS,
	type NoConversationRequest,
	type NoModelSend,
	SESSION_REQUEST_PATHS,
	type SessionRequestBinding,
	SessionRequestCensus,
	SessionRequestCensusError,
	type SessionRequestPath,
	type SessionRequestTicket,
	StaleRequestError,
} from "./session-request-census";
import { cfgProvidersMaxInFlightRequests, validateProviderMaxInFlightRequests } from "./settings";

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

/**
 * The gates a session tree puts every send under at the send point, beside the ticket, `/pause` and the model-call
 * guards: its cost gate, and the settings its in-flight caps are read from (`providers.maxInFlightRequests` and a
 * provider's own concurrency cap, `task/provider-concurrency.ts`). A send with a session's ticket meets its issuer's
 * ({@link SessionSender}); a no-conversation send meets the gates it runs under ({@link withSendGates}), else those of
 * the session whose model-call scope it runs in ({@link installSendGates}), else none: outside every session no tree's
 * budget or caps apply, and pi-ai's process-wide in-flight limits still do.
 */
export interface SendGates {
	/** The tree's cost gate now: a root's is replaced on `/new` and on a switch to another saved session. */
	costGate(): CostGateApi | undefined;
	/** The settings the in-flight caps are read from, per send; none leaves pi-ai's process-wide limits alone. */
	settings(): Settings | undefined;
	/**
	 * Hears each refusal the cost gate makes in the step that sends a request under these gates. A session's own
	 * gates report it as its cost cap's model-call guard reports the call it holds: that guard reads the cap in the
	 * same step, after this read, so a refusal here must end as the guard's would. With it, a stream ends on a held
	 * failed reply instead of the error. The refusal is held either way (`CostCapError`), so no retry or fallback
	 * sends the request again.
	 */
	reportCostRefusal?(refusal: CostCapRefusal): void;
}

const scopedGates = new WeakMap<object, SendGates>();
const runningGates = new AsyncLocalStorage<SendGates>();
/** Per scope, its own model-call guard's refusal over the cost cap of its gates ({@link installSendGates}). */
const capGuards = new WeakMap<object, () => string | undefined>();

/**
 * Puts every no-conversation send made in model-call `scope` (a session's) under `gates`. With `capGuard`, a
 * model-call guard of `scope` refuses with `capGuard`'s reason when `gates`' cost cap is reached (the session's
 * cost-cap guard), so the send point reads that cap through it, in the shape the guard refuses with
 * ({@link capGuardOf}). Returns the removal.
 */
export function installSendGates(
	scope: object,
	gates: SendGates,
	options?: { capGuard?: () => string | undefined },
): () => void {
	scopedGates.set(scope, gates);
	if (options?.capGuard) capGuards.set(scope, options.capGuard);
	else capGuards.delete(scope);
	return () => {
		if (scopedGates.get(scope) !== gates) return;
		scopedGates.delete(scope);
		capGuards.delete(scope);
	};
}

/**
 * Runs `fn` with `gates` as the gates of every no-conversation send it makes, across its awaits: for work of a session
 * tree that may run outside the session's model-call scope (a skill description compressed while the session is built).
 */
export function withSendGates<T>(gates: SendGates | undefined, fn: () => T): T {
	return gates ? runningGates.run(gates, fn) : fn();
}

/** The gates of the session tree a tool's session belongs to: its cost gate and its settings, read per send. */
export function sessionGates(session: { readonly costGate?: CostGateApi; readonly settings: Settings }): SendGates {
	return { costGate: () => session.costGate, settings: () => session.settings };
}

/** The gates a send with `ticket` meets ({@link SendGates}), read where the send starts. */
function gatesOf(ticket: SendTicket): SendGates | undefined {
	if (!mintedNoConversation.has(ticket)) return issuers.get(ticket)?.gates;
	const running = runningGates.getStore();
	if (running) return running;
	const scope = currentModelCallScope();
	return scope === undefined ? undefined : scopedGates.get(scope);
}

/** The cost gate's refusal of the next model request under `gates`, thrown as {@link CostCapError}. */
function admitCost(gates: SendGates | undefined): void {
	const refusal = gates?.costGate()?.check();
	if (refusal) throw new CostCapError(refusal);
}

/**
 * The cost refusals made in the step that sends under gates that report their own ({@link holdOwnCostRefusal}): the
 * ones a stream ends on a held failed reply for ({@link heldCostReply}). Every {@link CostCapError} is held from its
 * creation, so the held mark cannot tell them apart: a refusal under gates that report none (a caller's own
 * `withSendGates`) still fails the stream with the error.
 */
const reportedCostRefusals = new WeakSet<CostCapError>();

/**
 * Has `gates` report `error`, a refusal of their cost gate in the step that sends, when they report their own refusals
 * ({@link SendGates.reportCostRefusal}), and records it as one of theirs ({@link reportedCostRefusals}). Any other
 * error is left as it is.
 */
function holdOwnCostRefusal(error: unknown, gates: SendGates | undefined): void {
	if (!gates?.reportCostRefusal || !(error instanceof CostCapError)) return;
	reportedCostRefusals.add(error);
	// Not in the probe's own step: the probe must change nothing while the transport reads it.
	queueMicrotask(() => gates.reportCostRefusal?.(error.refusal));
}

/**
 * The failed reply a stream to `model` ends with when its send's cost gate refused it under gates that report the
 * refusal ({@link holdOwnCostRefusal}): a held call's reply, as a call the session's model-call guard holds ends.
 * `undefined` for any other refusal, which fails the stream as it is.
 */
function heldCostReply(model: Model<Api>, refusal: unknown): AssistantMessage | undefined {
	if (!(refusal instanceof CostCapError) || !reportedCostRefusals.has(refusal)) return undefined;
	const reply: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: refusal.message,
		timestamp: Date.now(),
	};
	AIError.markHeldModelCall(reply);
	return reply;
}

/**
 * The cap refusal of the guard that the model-call scope this runs in reads `gates`' cost cap with
 * ({@link installSendGates}), or `undefined` when no guard of the scope reads that gate. A ticket's hold reads the
 * cap through it, so a refused request ends as the guard ends it, held, with the session's one report of the cap; and
 * where the step that sends reads the guards after the hold, with nothing that can wait between them, the hold
 * leaves the read to that step ({@link ticketHold}).
 */
function capGuardOf(gates: SendGates | undefined): (() => string | undefined) | undefined {
	const scope = currentModelCallScope();
	const capGuard = scope === undefined ? undefined : capGuards.get(scope);
	if (!capGuard) return undefined;
	const gate = gates?.costGate();
	return gate !== undefined && scopedGates.get(scope as object)?.costGate() === gate ? capGuard : undefined;
}

/** `providers.maxInFlightRequests` of `gates`' settings; `undefined` leaves pi-ai's process-wide limits. */
function inFlightLimits(gates: SendGates | undefined): Record<string, number> | undefined {
	const settings = gates?.settings();
	return settings ? validateProviderMaxInFlightRequests(cfgProvidersMaxInFlightRequests.get(settings)) : undefined;
}

/**
 * Waits for the slots `gates`' in-flight caps give one request to `provider`, and returns their release: a slot of the
 * provider's own concurrency cap (`task/provider-concurrency.ts`), and a `providers.maxInFlightRequests` slot unless
 * pi-ai's chat dispatch takes that one itself (`chatDispatch`). `undefined`, with no await, when there is none to wait
 * for. `signal` ends the wait.
 */
function inFlightSlots(
	gates: SendGates | undefined,
	provider: string,
	signal: AbortSignal | null | undefined,
	chatDispatch: boolean,
): Promise<() => void> | undefined {
	const settings = gates?.settings();
	const semaphore = settings ? getProviderSemaphore(settings, provider) : undefined;
	if (!semaphore && chatDispatch) return undefined;
	return (async () => {
		if (semaphore) await semaphore.acquire(signal ?? undefined);
		let permit: (() => Promise<void>) | undefined;
		try {
			if (!chatDispatch) {
				permit = await acquireProviderInFlightPermit(provider, inFlightLimits(gates), signal ?? undefined);
			}
		} catch (error) {
			semaphore?.release();
			throw error;
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			semaphore?.release();
			void permit?.();
		};
	})();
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

	readonly #gates: SendGates | undefined;

	/** `gates` are the session tree's: every send with a ticket this sender issued meets them. */
	constructor(check: (ticket: SessionRequestTicket) => void, gates?: SendGates) {
		this.#check = check;
		this.#gates = gates;
	}

	/** The gates every send with a ticket of this sender meets ({@link SendGates}). */
	get gates(): SendGates | undefined {
		return this.#gates;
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
 * that throws there fails the attempt with nothing sent. The cost gate of the send's `gates` is read in the same check
 * ({@link CostCapError}), so a request that waited for a slot, for `/pause` or for a retry is refused when it would go
 * out. For a model call (`modelCall` names its model, read in that step) in a scope whose own guard reads that cost
 * gate ({@link capGuardOf}), the cap is read through that guard's refusal instead, once, after the last wait: by the
 * probe in the step that sends, which refuses as the guard does (`ModelCallRefusedError`, held), unless that step
 * reads the model-call guards next ({@link guardReadFollows}), whose read is then the one. A transport that waits
 * after an earlier read, and reads this hold again at its own wire, meets the cap there. `onRefusal` hears of each
 * refusal the check throws.
 */
function ticketHold(
	ticket: SendTicket,
	signal: AbortSignal | null | undefined,
	next: DispatchHold | undefined,
	onRefusal: ((error: unknown) => void) | undefined,
	gates: SendGates | undefined = gatesOf(ticket),
	modelCall?: () => Model<Api> | undefined,
): DispatchHold {
	const check = (atWire: boolean): void => {
		try {
			checkTicket(ticket);
			const model = modelCall?.();
			const capGuard = model === undefined ? undefined : capGuardOf(gates);
			if (!capGuard) admitCost(gates);
			// The answer is not the last read: this hold must be read at the wire (`requiresWireRead`), and its probe,
			// read there after every wait, reads the cap.
			else if (atWire && !guardReadFollows()) {
				const reason = capGuard();
				if (reason !== undefined) throw new ModelCallRefusedError(model as Model<Api>, reason);
			}
		} catch (error) {
			holdOwnCostRefusal(error, gates);
			onRefusal?.(error);
			throw error;
		}
	};
	const inner: DispatchHold = () => {
		const pending = next?.();
		if (!pending) return check(false);
		return Promise.resolve(pending).then(() => check(false));
	};
	inner.isClosed = () => {
		if (next?.isClosed?.() === true) return true;
		check(true);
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
 * the caller's own hold, answers before the ticket is checked. `gates` names the session tree whose cost gate the
 * check reads, for a hold made outside the work that sends behind it; by default they are the ticket's.
 */
export function sendHold(
	ticket: SendTicket,
	signal?: AbortSignal | null,
	next?: DispatchHold,
	gates?: SendGates,
): DispatchHold {
	return ticketHold(ticket, signal, next, undefined, gates ?? gatesOf(ticket));
}

/** One send's options with the ticket's hold in place, and the stale refusal its check met, if any. */
interface TicketedSend {
	readonly options: SimpleStreamOptions;
	refusal: unknown;
}

function beginSend(
	ticket: SendTicket,
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
	gates: SendGates | undefined,
): TicketedSend {
	// A refusal ends the request: the provider's own retry loop would otherwise ask the hold again, and back off,
	// for a request that can never go out.
	const stop = new AbortController();
	const send: { options: SimpleStreamOptions; refusal: unknown } = {
		options: {},
		refusal: undefined,
	};
	const hold = ticketHold(
		ticket,
		options?.signal,
		options?.beforeDispatch,
		error => {
			if (send.refusal !== undefined) return;
			send.refusal = error;
			// Not in the probe's own step: the probe must change nothing while the transport reads it.
			queueMicrotask(() => stop.abort(error));
		},
		gates,
		() => model,
	);
	// The tree's `providers.maxInFlightRequests`, which pi-ai's chat dispatch applies; a caller's own wins.
	const maxInFlightRequests = options?.maxInFlightRequests ?? inFlightLimits(gates);
	send.options = {
		...withoutCarriedTicket(options),
		signal: options?.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal,
		beforeDispatch: hold,
		...(maxInFlightRequests ? { maxInFlightRequests } : {}),
	};
	return send;
}

/**
 * `opening`'s events once it is open, ending on the send's refusal when its check refused: the stream fails with that
 * error (a {@link StaleRequestError} names its cause), whatever failure the transport built from it. A cost refusal
 * the send's gates reported ({@link holdOwnCostRefusal}) ends the stream on a held failed reply to `model` instead
 * ({@link heldCostReply}).
 */
function endingOnRefusal(
	opening: AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
	send: TicketedSend | undefined,
	model?: Model<Api>,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	let started = false;
	const endOn = (refusal: unknown): void => {
		const held = model ? heldCostReply(model, refusal) : undefined;
		if (!held) {
			outer.fail(refusal);
			return;
		}
		if (!started) outer.push({ type: "start", partial: held });
		outer.push({ type: "error", reason: "error", error: held });
	};
	if (!(opening instanceof Promise)) outer.forwardLocalWorkFrom(opening);
	void (async () => {
		try {
			const inner = opening instanceof Promise ? await opening : opening;
			if (opening instanceof Promise) outer.forwardLocalWorkFrom(inner);
			for await (const event of inner) {
				if (event.type === "error" && send?.refusal !== undefined) {
					endOn(send.refusal);
					return;
				}
				if (event.type === "start") started = true;
				outer.push(event);
				if (event.type === "done" || event.type === "error") return;
			}
			const result = await inner.result();
			if (send?.refusal !== undefined && result.stopReason !== "stop") endOn(send.refusal);
			else outer.end(result);
		} catch (error) {
			endOn(send?.refusal ?? error);
		} finally {
			outer.forwardLocalWorkFrom(undefined);
		}
	})();
	return outer;
}

/**
 * `open`'s stream, opened once `gates`' in-flight caps for `provider` give it its slots ({@link inFlightSlots}), which it
 * holds until it ends; opened at once, in this step, when there are none to wait for (a throw then is the caller's).
 */
function openWithinCaps(
	gates: SendGates | undefined,
	provider: string,
	signal: AbortSignal | null | undefined,
	chatDispatch: boolean,
	open: () => AssistantMessageEventStream,
): AssistantMessageEventStream | Promise<AssistantMessageEventStream> {
	const slots = inFlightSlots(gates, provider, signal, chatDispatch);
	if (!slots) return open();
	return slots.then(release => {
		let opened: AssistantMessageEventStream;
		try {
			opened = open();
		} catch (error) {
			release();
			throw error;
		}
		opened.result().then(release, release);
		return opened;
	});
}

/**
 * Stream one request to `model`, checking `ticket` as the last step before it leaves ({@link sendHold}), under the
 * send's gates ({@link SendGates}): a cost gate that refuses throws {@link CostCapError} before anything is built, the
 * in-flight caps hold the request until it has its slots, and the reply's cost is added to the gate.
 */
export function sendStream<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	ticket: SendTicket,
): AssistantMessageEventStream {
	const gates = gatesOf(ticket);
	admitCost(gates);
	const gate = gates?.costGate();
	const send = beginSend(ticket, model, options, gates);
	let opening: AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
	try {
		opening = openWithinCaps(gates, model.provider, send.options.signal, true, () =>
			streamSimple(model, context, send.options),
		);
	} catch (error) {
		throw send.refusal ?? error;
	}
	const stream = endingOnRefusal(opening, send, model);
	return gate ? gate.meter(stream) : stream;
}

/**
 * Complete one request to `model`, checking `ticket` as the last step before it leaves ({@link sendHold}), under the
 * send's gates as {@link sendStream} is: each attempt's cost is added to the cost gate, and the reply's when the
 * transport reports no attempt. A refused send rejects with the refusal instead of returning a failed reply.
 */
export async function sendComplete<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: (SimpleStreamOptions & { onAttempt?: (message: AssistantMessage) => void }) | undefined,
	ticket: SendTicket,
): Promise<AssistantMessage> {
	const gates = gatesOf(ticket);
	admitCost(gates);
	const gate = gates?.costGate();
	const send = beginSend(ticket, model, options, gates);
	const onAttempt = options?.onAttempt;
	let attempts = 0;
	let reply: AssistantMessage;
	const release = await inFlightSlots(gates, model.provider, send.options.signal, true);
	try {
		reply = await completeSimple(model, context, {
			...send.options,
			onAttempt: message => {
				attempts++;
				gate?.record(message.usage.cost.total);
				onAttempt?.(message);
			},
		});
	} catch (error) {
		throw send.refusal ?? error;
	} finally {
		release?.();
	}
	// A transport that reports no attempt (a stub, a reply without usage) adds the reply's cost, if it has one.
	if (attempts === 0) gate?.record(reply.usage?.cost?.total ?? 0);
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
 * One judgment call: a native judgment is a model call of its own, so it first waits for a slot of the in-flight caps
 * of `ticket`'s gates for the judge's provider, as every other send does. Then it sends with the ticket's hold
 * ({@link sendHold}) in its options, after the caller's own hold. The wait comes before the call, so the hold's check
 * still runs in the step that sends.
 */
async function judgeWithinGates<T>(
	provider: string,
	ticket: SendTicket,
	options: JudgeOptions | undefined,
	send: (options: JudgeOptions) => Promise<T>,
): Promise<T> {
	const release = await inFlightSlots(gatesOf(ticket), provider, options?.signal, false);
	try {
		return await send(withTicketHold(ticket, options));
	} finally {
		release?.();
	}
}

/**
 * A native judge of `model` (`createNativeJudge`) whose every request carries `ticket` to the send point
 * ({@link judgeWithinGates}).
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
		judge: (request, options) =>
			judgeWithinGates(judge.provider, ticket, options, sent => judge.judge(request, sent)),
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

/**
 * `streamFn` with each cost-cap refusal it throws for a model call of a session's run (a `model-call` ticket, which
 * only the main loop sends with) reported to `report`, as the session's stream function reports its own read of the
 * cap. A retry the image fallback makes after its wait meets the send point's first read here; that refusal is the
 * run's, held ({@link CostCapError}), and reported once, so turn recovery neither retries it nor falls back. A refusal
 * of another request (a warm replay) is not the run's, and is not reported.
 */
export function reportingLoopCapRefusals(streamFn: StreamFn, report: (refusal: CostCapRefusal) => void): StreamFn {
	return (model, context, options) => {
		try {
			return streamFn(model, context, options);
		} catch (error) {
			const ticket = carriedSendTicket(options);
			if (error instanceof CostCapError && ticket && "path" in ticket && ticket.path === "model-call") {
				report(error.refusal);
			}
			throw error;
		}
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Sends with no request builder in front: transports other than chat (images, speech, transcription, prewarm),
// requests a caller builds by hand (web search, provider file uploads), and the hosts that forward an outside
// client's request (the auth gateway, legacy extension shims). Each takes its ticket as a required parameter, as
// sendStream and sendComplete do; the ticket's check runs where the request reaches the wire.
// ---------------------------------------------------------------------------------------------------------------

/**
 * What a send through {@link ticketedFetch} is to the send point's gates: the model it calls, or, for a send that is
 * no model call of its own, the key of its entry in `NO_MODEL_SENDS` ({@link session-request-census}), which says why
 * it names none and where its slot is taken. A provider-file request names the provider whose slot it takes; the auth
 * gateway's chat request names none, because pi-ai's chat dispatch took its slot ({@link startTicketedAuthGateway}).
 */
export type SendTarget =
	| Model<Api>
	| { readonly noModel: Exclude<NoModelSend, "auth-gateway-chat">; readonly provider: string }
	| { readonly noModel: "auth-gateway-chat" };

/**
 * `fetchImpl` (default: the global `fetch`) with `ticket` checked as the last step of each call: the call waits out
 * `/pause` ({@link sendHold}), and the probe that reads the gate and the ticket runs in the same synchronous step as
 * `fetchImpl` ({@link dispatchWhenOpen}). A refused ticket fails the call with the refusal, and nothing is sent; so does
 * the send's cost gate ({@link SendGates}), read in the same step.
 *
 * The method is read in that step too, from the request as it goes out (`requestMethod`): a caller that rewrites
 * `init` while the request waits is judged on what it sends. A POST to a model `target` reads the model-call guards
 * there: a cooldown recorded while the request waited holds it, and the call rejects with `ModelCallRefusedError`. A
 * POST holds one in-flight slot of `target`'s provider (its own concurrency cap and `providers.maxInFlightRequests`),
 * taken before the request waits out `/pause` and kept until the response arrives; a request that becomes a POST
 * while it waits takes its slot then, and meets the hold again before it is sent. Any other method (the GET of an
 * image a generation already made) is no model call: it reads no guard and takes no slot.
 *
 * The auth gateway's chat target sends only inside pi-ai's chat dispatch, its census send point
 * (`NO_MODEL_SENDS["auth-gateway-chat"]`): there the dispatch took the request's one slot, and the guards of the
 * dispatch's model are read in the step that sends. A call outside a chat dispatch is refused with
 * `SessionRequestCensusError`, and nothing is sent.
 *
 * Each redirect hop is a send of its own through all of the above (`followingRedirects`): native fetch would send a
 * redirected POST again inside one call, past the ticket, the cost gate and the guards.
 */
export function ticketedFetch(ticket: SendTicket, fetchImpl: FetchImpl | undefined, target: SendTarget): FetchImpl {
	const sendFetch = fetchImpl ?? fetch;
	const chat = "noModel" in target && target.noModel === "auth-gateway-chat";
	const provider = "provider" in target ? target.provider : undefined;
	const checked: FetchImpl = (input, init) => {
		const model = chat ? chatDispatchModel() : "noModel" in target ? undefined : target;
		if (chat && !model) {
			return Promise.reject(
				new SessionRequestCensusError(
					"An auth gateway chat request reached the send point outside pi-ai's chat dispatch, its census send point (NO_MODEL_SENDS); nothing was sent.",
				),
			);
		}
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		const gates = gatesOf(ticket);
		let slotted = false;
		let release: (() => void) | undefined;
		const send = (): Promise<Response> =>
			dispatchWhenOpen(
				// A POST to a model is a model call; any other method is none, and meets the cost gate as before.
				ticketHold(ticket, signal, undefined, undefined, gates, () =>
					requestMethod(input, init) === "POST" ? model : undefined,
				),
				signal,
				() => {
					// Read here, from the request as it goes out: a caller that rewrites `init` while the request waits
					// is judged on the method it sends, and `post` is a POST.
					if (requestMethod(input, init) !== "POST") return sendFetch(input, init);
					if (provider !== undefined && !slotted) return withinSlot();
					if (model) assertModelCallAllowed(model);
					return sendFetch(input, init);
				},
				undefined,
				// A POST to a model that has its slot reads the guards first, above; any other round reads none.
				() => model !== undefined && requestMethod(input, init) === "POST" && (provider === undefined || slotted),
			);
		const withinSlot = async (): Promise<Response> => {
			slotted = true;
			release = await inFlightSlots(gates, provider as string, signal, false);
			return send();
		};
		// A POST waits for its slot before it waits out `/pause`, so the hold's check stays in the step that sends.
		const sent = provider !== undefined && requestMethod(input, init) === "POST" ? withinSlot() : send();
		return sent.finally(() => release?.());
	};
	return followingRedirects(checked);
}

/**
 * `fetchImpl` within the in-flight caps of `gates` for `model`'s provider: a POST waits for their slots, and holds them
 * until the response arrives; any other method is no model call and waits for none. For a transport that sends by its
 * own fetch behind a {@link sendHold} (Mnemopi's remote completion and embedding): the hold reads the rest of the
 * send's gates in the step that sends, and this fetch must wrap it, so the wait for a slot comes before that step.
 */
export function cappedFetch(model: Model<Api>, fetchImpl: FetchImpl, gates: SendGates | undefined): FetchImpl {
	return (input, init) => {
		// As `fetch` sends it (`requestMethod`): `post` is a POST.
		if (requestMethod(input, init) !== "POST") return fetchImpl(input, init);
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		return (async () => {
			const release = await inFlightSlots(gates, model.provider, signal, false);
			try {
				return await fetchImpl(input, init);
			} finally {
				release?.();
			}
		})();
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
 * Transcribe audio with `model`; its request goes through {@link ticketedFetch} with `model`, as every model call
 * through this module does: it waits for the in-flight caps and out `/pause`, and the ticket, the cost gate and the
 * cooldown of `model` (the model-call guards, which `transcribeAudio` itself does not read) are checked as the last
 * step before it leaves. A cooling transcription model holds dictation as it holds every other model call.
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
	return transcribeAudio(model, request, { ...options, fetch: ticketedFetch(ticket, fetchImpl, model) });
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
 * are checked there, so a refusal ends the request unretried. Send it through {@link sendModelRequest} (a model target
 * of {@link ticketedFetch}), so each attempt also waits out `/pause` and reads the guards again in the step that sends.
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

/**
 * One stream a provider's own function sends (`open`), under the model-call guards and the send's gates as
 * {@link sendStream} has them: the cost gate read before anything is built, the in-flight caps (pi-ai's chat dispatch
 * takes no slot for a provider's own function), the ticket's hold over the caller's, and the reply's cost metered.
 * The options carry the transport fetch as pi-ai's chat dispatch builds it (`withTransportFetch`), with the ticket's
 * hold inside: each HTTP attempt and each redirect hop reads the guards in the step that sends, after the provider's
 * last hook (`onPayload`), where a provider's own fetch would fall back to the global one.
 */
function sendProviderStream<TOptions extends { signal?: AbortSignal; beforeDispatch?: DispatchHold }>(
	model: Model<Api>,
	options: TOptions,
	ticket: SendTicket,
	open: (options: TOptions) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const gates = gatesOf(ticket);
	admitCost(gates);
	const gate = gates?.costGate();
	const opening = openWithinCaps(gates, model.provider, options.signal, false, () =>
		guardModelCall(model, () =>
			open(
				withTransportFetch(model, {
					...options,
					beforeDispatch: ticketHold(
						ticket,
						options.signal,
						options.beforeDispatch,
						undefined,
						gates,
						() => model,
					),
				}),
			),
		),
	);
	const stream = opening instanceof Promise ? endingOnRefusal(opening, undefined) : opening;
	return gate ? gate.meter(stream) : stream;
}

/** Stream one OpenAI Responses request with the provider's own options ({@link sendProviderStream}). */
export function sendOpenAIResponsesStream(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions,
	ticket: SendTicket,
): AssistantMessageEventStream {
	return sendProviderStream(model, options, ticket, sent => streamOpenAIResponses(model, context, sent));
}

/** Stream one OpenAI Chat Completions request with the provider's own options ({@link sendProviderStream}). */
export function sendOpenAICompletionsStream(
	model: Model<"openai-completions">,
	context: Context,
	options: OpenAICompletionsOptions,
	ticket: SendTicket,
): AssistantMessageEventStream {
	return sendProviderStream(model, options, ticket, sent => streamOpenAICompletions(model, context, sent));
}

/** Stream one Anthropic Messages request with the provider's own options ({@link sendProviderStream}). */
export function sendAnthropicStream(
	model: Model<"anthropic-messages">,
	context: Context,
	options: AnthropicOptions | undefined,
	ticket: SendTicket,
): AssistantMessageEventStream {
	return sendProviderStream(model, options ?? {}, ticket, sent => streamAnthropic(model, context, sent));
}

/**
 * The auth gateway's upstream transports with every provider request its routes send going through
 * {@link ticketedFetch}. A route that sends past pi-ai's chat dispatch (an embedding, image, rerank, speech,
 * transcription, judgment or video request) names the model it resolved (`modelFetch`), so the request reads its
 * cooldown and takes its provider's slot at the send point. A chat route's send point is pi-ai's chat dispatch
 * (`auth-gateway-chat` in `NO_MODEL_SENDS`): the dispatch takes the request's one slot, and its fetch reads the
 * dispatch's model's guards in the step that sends.
 */
function ticketedGatewayFetch(
	options: AuthGatewayRouteOptions,
	ticket: SendTicket,
): Pick<AuthGatewayRouteOptions, "fetch" | "modelFetch"> {
	return {
		fetch: ticketedFetch(ticket, options.fetch, { noModel: "auth-gateway-chat" }),
		modelFetch: model => ticketedFetch(ticket, options.fetch, model),
	};
}

/** The auth gateway's HTTP server; its routes send as {@link ticketedGatewayFetch}. */
export function startTicketedAuthGateway(options: AuthGatewayBootOptions, ticket: SendTicket): AuthGatewayServerHandle {
	return startAuthGateway({ ...options, ...ticketedGatewayFetch(options, ticket) });
}

/** The auth gateway's routes without a listener (`omp auth-gateway stdio`), sending as {@link startTicketedAuthGateway}. */
export function createTicketedAuthGatewayRouter(
	options: AuthGatewayRouteOptions,
	ticket: SendTicket,
): AuthGatewayRouter {
	return createAuthGatewayRouter({ ...options, ...ticketedGatewayFetch(options, ticket) });
}

/**
 * `call`, a send whose first parameter is its model and whose last is its options, with each request it sends going
 * through {@link ticketedFetch} over `options.fetch` for that model: it waits for the provider's slot and out `/pause`,
 * and reads the model's guards and checks `ticket` as the last step before it leaves.
 */
function fetchingCall<Args extends [Model<Api>, ...unknown[]], Result>(
	ticket: SendTicket,
	call: (...args: Args) => Result,
): (...args: Args) => Result {
	const optionsAt = call.length - 1;
	return (...args) => {
		const sent = [...args] as unknown[];
		const options = sent[optionsAt] as { fetch?: FetchImpl } | undefined;
		sent[optionsAt] = { ...options, fetch: ticketedFetch(ticket, options?.fetch, args[0]) };
		return call(...(sent as Args));
	};
}

/** `judge` with each judgment call sent as {@link judgeWithinGates} sends it. */
function ticketedJudge(judge: NativeJudge, ticket: SendTicket): NativeJudge {
	const send = judge.judge.bind(judge);
	judge.judge = (request, options) => judgeWithinGates(judge.provider, ticket, options, sent => send(request, sent));
	return judge;
}

/**
 * pi-ai's root send functions for a legacy extension (`extensibility/legacy-pi-ai-shim.ts`), each sending with
 * `ticket` through this module's gates. The chat functions take the ticket's hold as {@link sendStream} and
 * {@link sendComplete} do; the judges send each judgment call as {@link nativeJudgeTransport} does; every other one
 * sends through {@link ticketedFetch} for the model it calls, transcription included, as {@link sendTranscription}.
 */
export function legacyPiAiSends(ticket: SendTicket) {
	class TicketedNativeJudge extends NativeJudge {
		constructor(...args: ConstructorParameters<typeof NativeJudge>) {
			super(...args);
			ticketedJudge(this, ticket);
		}
	}
	return {
		NativeJudge: TicketedNativeJudge,
		chatTextBackend: ((model, options) => chatJudgeTransport(model, options, ticket)) as typeof chatTextBackend,
		// `complete` and `stream` meet the gates `sendComplete` and `sendStream` apply: the cost gate at the start and in
		// the last step, the in-flight caps, and the reply's cost added to the gate.
		complete: (async (model, context, options) => {
			const gates = gatesOf(ticket);
			admitCost(gates);
			const send = beginSend(ticket, model, options as SimpleStreamOptions | undefined, gates);
			let reply: AssistantMessage;
			const release = await inFlightSlots(gates, model.provider, send.options.signal, true);
			try {
				reply = await completeRequest(model, context, send.options as typeof options);
			} catch (error) {
				throw send.refusal ?? error;
			} finally {
				release?.();
			}
			gates?.costGate()?.record(reply.usage?.cost?.total ?? 0);
			if (send.refusal !== undefined && reply.stopReason !== "stop") throw send.refusal;
			return reply;
		}) as typeof completeRequest,
		completeSimple: ((model, context, options) =>
			sendComplete(model, context, options, ticket)) as typeof completeSimple,
		createNativeJudge: ((model, connection) =>
			ticketedJudge(createNativeJudge(model, connection), ticket)) as typeof createNativeJudge,
		downloadOpenRouterVideo: fetchingCall(ticket, downloadOpenRouterVideo),
		downloadVideo: fetchingCall(ticket, downloadVideo),
		embed: fetchingCall(ticket, embed),
		embedOpenAI: fetchingCall(ticket, embedOpenAI),
		generateAntigravityImage: fetchingCall(ticket, generateAntigravityImage),
		generateFactoryDroidImage: fetchingCall(ticket, generateFactoryDroidImage),
		generateGoogleImage: fetchingCall(ticket, generateGoogleImage),
		generateHostedImage: fetchingCall(ticket, generateHostedImage),
		generateImage: fetchingCall(ticket, generateImage),
		generateOpenAIImage: fetchingCall(ticket, generateOpenAIImage),
		generateOpenRouterImage: fetchingCall(ticket, generateOpenRouterImage),
		pollOpenRouterVideo: fetchingCall(ticket, pollOpenRouterVideo),
		pollVideo: fetchingCall(ticket, pollVideo),
		postSpeechRequest: fetchingCall(ticket, postSpeechRequest),
		rerank: fetchingCall(ticket, rerank),
		rerankOpenRouter: fetchingCall(ticket, rerankOpenRouter),
		stream: ((model, context, options) => {
			const gates = gatesOf(ticket);
			admitCost(gates);
			const gate = gates?.costGate();
			const send = beginSend(ticket, model, options as SimpleStreamOptions | undefined, gates);
			let opening: AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
			try {
				opening = openWithinCaps(gates, model.provider, send.options.signal, true, () =>
					streamRequest(model, context, send.options as typeof options),
				);
			} catch (error) {
				throw send.refusal ?? error;
			}
			const stream = endingOnRefusal(opening, send, model);
			return gate ? gate.meter(stream) : stream;
		}) as typeof streamRequest,
		streamSimple: ((model, context, options) => sendStream(model, context, options, ticket)) as typeof streamSimple,
		submitOpenRouterVideo: fetchingCall(ticket, submitOpenRouterVideo),
		submitVideo: fetchingCall(ticket, submitVideo),
		synthesizeOpenAiSpeech: fetchingCall(ticket, synthesizeOpenAiSpeech),
		synthesizeSpeech: fetchingCall(ticket, synthesizeSpeech),
		synthesizeXaiSpeech: fetchingCall(ticket, synthesizeXaiSpeech),
		transcribeAudio: fetchingCall(ticket, transcribeAudio),
		transcribeOpenAI: fetchingCall(ticket, transcribeOpenAI),
	};
}
