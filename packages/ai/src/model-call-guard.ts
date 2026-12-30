import { AsyncLocalStorage } from "node:async_hooks";
import { followingRedirects } from "@oh-my-pi/pi-utils";
import { markHeldModelCall, runModelCall } from "./error/flags";
import type { Api, AssistantMessage, FetchImpl, Model, Usage } from "./types";
import { AssistantMessageEventStream } from "./utils/event-stream";

/**
 * A process-wide check on model calls. Every chat call passes {@link stream} or {@link streamSimple}
 * (`complete` and `completeSimple` go through them), and image generation, speech synthesis, `embed`,
 * `rerank`, `submitVideo` and native judgments pass their own entries; each consults the registered guards
 * before the request is built. A host can so hold a model for every caller at once, a run already in flight
 * included, without each caller checking for itself.
 *
 * A guard registered with a scope sees only the calls made inside {@link runInModelCallScope} with
 * that scope, and the calls made outside every scope; a guard without one sees every call. So one
 * host's guard does not hold another host's calls in the same process when both enter their scopes.
 * A guard registered with `ownScopeOnly` sees its scope's calls alone, not the calls made outside every
 * scope either: a session's cost cap holds that session's calls, never a standalone call of the process.
 */
export interface ModelCallGuard {
	/** A reason when no request may go to `model` now; `undefined` lets the call through. */
	refuse(model: Model<Api>): string | undefined;
	/**
	 * Sees how every call it let through ended: a stream's final message (a failed one included), or
	 * the error a request threw.
	 */
	settled?(model: Model<Api>, outcome: unknown): void;
}

/**
 * A model call a {@link ModelCallGuard} held: no request was sent. Its message is the guard's reason; it is never a
 * provider's refusal, whatever that reason says (`isHeldModelCall`).
 */
export class ModelCallRefusedError extends Error {
	readonly provider: string;
	readonly model: string;
	/** Set by `markHeldModelCall`: this failure is a held call's, so no provider judged it. */
	declare readonly heldByModelCallGuard: true;

	constructor(model: Model<Api>, reason: string) {
		super(reason);
		this.name = "ModelCallRefusedError";
		this.provider = model.provider;
		this.model = model.id;
		markHeldModelCall(this);
	}
}

interface GuardEntry {
	readonly guard: ModelCallGuard;
	readonly scope: object | undefined;
	/** With a scope: sees that scope's calls alone, not the calls made outside every scope. */
	readonly ownScopeOnly: boolean;
}

const guards = new Set<GuardEntry>();
const scopeStorage = new AsyncLocalStorage<object>();

/**
 * Registers `guard` for the model calls of this process: with `scope`, only those made inside that
 * scope or outside every scope, and with `options.ownScopeOnly` as well, only those made inside that
 * scope. Returns its removal.
 */
export function addModelCallGuard(
	guard: ModelCallGuard,
	scope?: object,
	options?: { ownScopeOnly?: boolean },
): () => void {
	const entry: GuardEntry = { guard, scope, ownScopeOnly: scope !== undefined && options?.ownScopeOnly === true };
	guards.add(entry);
	return () => {
		guards.delete(entry);
	};
}

/** Runs `fn` with `scope` as the scope of every model call it makes, across its awaits and timers. */
export function runInModelCallScope<T>(scope: object | undefined, fn: () => T): T {
	return scope === undefined ? fn() : scopeStorage.run(scope, fn);
}

/** The scope the current call runs in ({@link runInModelCallScope}), if any: a host reads its own state of a scope by it. */
export function currentModelCallScope(): object | undefined {
	return scopeStorage.getStore();
}

function applicable(): GuardEntry[] {
	const scope = scopeStorage.getStore();
	return Array.from(guards).filter(
		entry => entry.scope === undefined || entry.scope === scope || (scope === undefined && !entry.ownScopeOnly),
	);
}

function refusal(entries: readonly GuardEntry[], model: Model<Api>): string | undefined {
	for (const { guard } of entries) {
		const reason = guard.refuse(model);
		if (reason !== undefined) return reason;
	}
	return undefined;
}

function report(entries: readonly GuardEntry[], model: Model<Api>, outcome: unknown): void {
	for (const { guard } of entries) guard.settled?.(model, outcome);
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** A call a guard held: no request, one error naming the guard's reason, marked held (`isHeldModelCall`). */
function refusedCall(model: Model<Api>, reason: string): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const failure: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "error",
		errorMessage: reason,
		timestamp: Date.now(),
	};
	events.push({ type: "start", partial: failure });
	markHeldModelCall(failure);
	events.push({ type: "error", reason: "error", error: failure });
	return events;
}

/**
 * Runs the streaming `call` unless a guard that sees it holds `model`, and reports the call's final
 * message to those guards before the caller's consumer sees the final event. The whole call, its first
 * guard read included, runs in its own model-call scope (`runModelCall`): a guard that holds `model` at
 * any read marks the failed reply the call ends with as held, whichever transport builds that reply, and
 * marks no other call (a caller this call is nested in, say).
 */
export function guardModelCall(
	model: Model<Api>,
	call: () => AssistantMessageEventStream,
): AssistantMessageEventStream {
	return runModelCall(model, () => {
		if (guards.size === 0) return call();
		const entries = applicable();
		const reason = refusal(entries, model);
		if (reason !== undefined) return refusedCall(model, reason);
		const events = call();
		events.result().then(
			message => report(entries, model, message),
			error => report(entries, model, error),
		);
		return events;
	});
}

/**
 * The guards' second read, right before a request leaves: the reason a guard that sees the current call
 * holds `model` now, else `undefined`. {@link guardModelCall} reads the guards when a call starts; a call
 * can then wait (a provider slot, a key resolution, a header resolution) or send again (an auth-retry
 * attempt, a transport retry after a backoff, a stream reopen, a fallback, a live steer). These sends read
 * them again, right before each one goes out: every attempt of the OpenAI and Codex HTTP transports, each
 * Codex and Responses WebSocket frame (in the same step as the frame, after its request dump; a Responses
 * stale-anchor resend included), the replay-safe stream retry, the native judgment loop, Bedrock
 * and Ollama attempts, each Gemini CLI endpoint attempt and empty-response resend, each Google send (the
 * global-endpoint retry after a regional 404 and each empty-response resend), each Cursor request (the
 * stream retry, HTTP/1 and wire-model fallbacks, after their `onPayload` hooks and proxy tunnel), each
 * GitLab Duo workflow socket run (and again on open, in the same step as its goal) and each tool result it
 * returns on a live socket, each pass of the Anthropic provider's retry loop, and pi-agent's remote
 * compaction. The transport fetch (`transportFetch`) reads them in the step of every POST it sends but its
 * unheld traffic (a workflow stop, a cancellation, a token mint), so a chat transport that sends through it
 * reads them there with no dispatch hold too. A request-style call (an embedding, a rerank, an image, speech,
 * a video job, a web search) reads them in the step of each POST it sends ({@link guardedFetch}), after the
 * key resolution and the headers it waits for. A transport not named here reads them once, when its call
 * starts. A send this read holds still ends the call with an error that carries the guard's reason (GitLab
 * Duo's goal-overflow rewrite leaves it as it is). The held call keeps the output
 * streamed before it, with its open text and thinking blocks closed (a held Cursor retry closes the ones the
 * first request left open; GitLab Duo closes them on every error). A held empty-response resend keeps the
 * answer before the resend: Google and Vertex reset the output only once the resend's response is accepted,
 * so a resend held at the regional URL or at the global URL after a regional 404 keeps that answer's thinking
 * and usage; Gemini CLI resets only after the resend's read, and resends only after an answer with no content
 * and no thinking, so it keeps that answer's usage.
 * {@link guardModelCall} reports that final message to its guards like any other.
 */
export function modelCallHoldReason(model: Model<Api>): string | undefined {
	return guards.size === 0 ? undefined : refusal(applicable(), model);
}

/** {@link modelCallHoldReason} for a streaming send: the held call's stream when held. */
export function heldModelCall(model: Model<Api>): AssistantMessageEventStream | undefined {
	const reason = modelCallHoldReason(model);
	return reason === undefined ? undefined : refusedCall(model, reason);
}

/** {@link modelCallHoldReason} for a request-style send: throws {@link ModelCallRefusedError} when held. */
export function assertModelCallAllowed(model: Model<Api>): void {
	const reason = modelCallHoldReason(model);
	if (reason !== undefined) throw new ModelCallRefusedError(model, reason);
}

/**
 * The method a fetch call sends, as the runtime puts it on the wire. The runtime's own `Request` decides it, so this
 * answers what goes out for every spelling: `post` and `POST` go out as `POST`; any other spelling of a standard
 * method (`pOsT`, `poſt` with a long s, `post ` with a space) and an empty method go out as `GET` in Bun, and are not a
 * POST here either. No locale or Unicode case folding applies: `poſt` upper-cases to `POST` in JavaScript, but it is
 * not sent as one. Every read of the guards that keys on the method compares this, at the step that sends, from the
 * request as it goes out. A method the runtime refuses (its `Request` throws) sends nothing; it is answered with ASCII
 * letters upper-cased.
 */
export function requestMethod(input: string | URL | Request, init?: RequestInit): string {
	const method = init?.method;
	if (method === undefined) return input instanceof Request ? input.method : "GET";
	try {
		return new Request("http://method.invalid/", { method }).method;
	} catch {
		return method.replace(/[a-z]/g, letter => letter.toUpperCase());
	}
}

/**
 * `fetchImpl` reading the guards right before each POST it sends for `model`, in the same synchronous step as the
 * call to `fetchImpl`: a held POST is not made, and the returned promise rejects with {@link ModelCallRefusedError}.
 * A request-style call reads the guards when it starts ({@link guardModelRequest}), then may wait (a key resolution,
 * configured headers) before it sends; this read holds a send whose guard started refusing during that wait. Any other
 * method (a job poll, a download) goes out as before. Each redirect hop is a send of its own, read again
 * (`followingRedirects`).
 */
export function guardedFetch(model: Model<Api>, fetchImpl: FetchImpl): FetchImpl {
	const guarded: FetchImpl = async (input, init) => {
		if (requestMethod(input, init) === "POST") assertModelCallAllowed(model);
		return fetchImpl(input, init);
	};
	if (fetchImpl.preconnect) guarded.preconnect = fetchImpl.preconnect;
	return followingRedirects(guarded);
}

/**
 * The URL of a `fetchWithRetry` request for `model`, read through the guards before every attempt: the
 * first and each retry after a backoff. `fetchWithRetry` resolves the URL outside its retry, so a held
 * attempt throws {@link ModelCallRefusedError} out of it unretried, and it leaves the caller's
 * `networkFailureError` as it is (that wraps only transport failures), so the held call keeps the guard's
 * reason.
 */
export function guardedRequestUrl<U extends string | URL>(model: Model<Api>, url: U): (attempt: number) => U {
	return () => {
		assertModelCallAllowed(model);
		return url;
	};
}

/**
 * Runs `request` unless a guard that sees it holds `model` (then rejects with
 * {@link ModelCallRefusedError}), and reports an error it throws to those guards before the caller
 * sees it. It runs in its own model-call scope, so its hold marks no call it is nested in.
 */
export function guardModelRequest<T>(model: Model<Api>, request: () => Promise<T>): Promise<T> {
	return runModelCall(model, async () => {
		if (guards.size === 0) return request();
		const entries = applicable();
		const reason = refusal(entries, model);
		if (reason !== undefined) throw new ModelCallRefusedError(model, reason);
		try {
			return await request();
		} catch (error) {
			report(entries, model, error);
			throw error;
		}
	});
}
