import { agentPauseGate, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	OneshotRetryOptions,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	getOpenAIStreamFirstEventTimeoutMs,
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
} from "@oh-my-pi/pi-ai/utils/idle-iterator";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import { cfgProvidersStreamFirstEventTimeoutSeconds, cfgProvidersStreamIdleTimeoutSeconds } from "../settings";

/** What is left for the next model to begin its answer after one request kept silent for as long as it may. */
const NEXT_MODEL_MS = 60_000;
/** The silence every request is allowed by default (`PI_STREAM_FIRST_EVENT_TIMEOUT_MS`). */
const DEFAULT_REQUEST_SILENCE_MS = 300_000;
/** A request that timed out sooner was not silent: something answered for the model. */
const MIN_SILENCE_MS = 60_000;
/** Packets that vanish hold a connection for about two minutes on the system's own limit. */
const CONNECT_TIMEOUT_MS = 10_000;
/** `setTimeout` fires at once past this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** How long a request to `model` may stay silent before its own watchdog ends it. */
function requestSilenceMs(model: Model, settings: Settings): number {
	const firstEventSeconds = cfgProvidersStreamFirstEventTimeoutSeconds.get(settings);
	if (firstEventSeconds >= 0) return firstEventSeconds > 0 ? firstEventSeconds * 1000 : Number.POSITIVE_INFINITY;
	const idleSeconds = cfgProvidersStreamIdleTimeoutSeconds.get(settings);
	const compat = model.compat;
	const idleMs =
		idleSeconds > 0
			? idleSeconds * 1000
			: getStreamIdleTimeoutMs(compat && "streamIdleTimeoutMs" in compat ? compat.streamIdleTimeoutMs : undefined);
	const firstEventMs = compat && "streamFirstEventTimeoutMs" in compat ? compat.streamFirstEventTimeoutMs : undefined;
	return Math.max(
		getStreamFirstEventTimeoutMs(idleMs, firstEventMs) || Number.POSITIVE_INFINITY,
		getOpenAIStreamFirstEventTimeoutMs(idleMs, firstEventMs) || Number.POSITIVE_INFINITY,
	);
}

/** How a request that no stream of ours carries reports itself to {@link ProviderSilence.bound}. */
export interface RemoteRequest {
	/** Called before each attempt. */
	sent: () => void;
	/** Called as the answer comes in: for its headers, then for each part. */
	answered: (part: "headers" | "content") => void;
}

/** What a request or a pause does now; `"ended"` is final, since a transport that was aborted can still report. */
type RequestState = "idle" | "waiting" | "answering" | "ended";

/**
 * The time an automatic compaction may go without an answer from any model provider: one limit over each request, each
 * pause before a request is sent again, and each method of the pass. An answer that begins starts the time again.
 * The time an answer takes, a wait the provider asked for, a wait for a request slot and a process pause do not count.
 *
 * The limit is the silence one request is allowed, and a minute for the next model. A model that reads a million
 * tokens is as silent as a dead one, so a shorter limit would end answers that were about to come.
 *
 * One count runs for all requests, since two summaries can be asked for at once. It goes on after the headers of an
 * answer, which a silent model's gateway can send too, but the limit ends nothing while an answer is under way: what
 * ends a request then is its own timeout.
 */
export class ProviderSilence {
	readonly #settings: Settings;
	readonly #ended = new AbortController();
	#limitMs = DEFAULT_REQUEST_SILENCE_MS + NEXT_MODEL_MS;
	#spentMs = 0;
	#countingSince: number | undefined;
	#timer: NodeJS.Timeout | undefined;
	/** Requests and pauses that wait for a provider. */
	#waiting = 0;
	/** Requests whose answer has begun. */
	#answering = 0;
	#stopListening: (() => void) | undefined;
	#providerRetried = false;
	/** The replies and errors of failed requests that the provider itself had sent again. */
	readonly #repeatedByProvider = new WeakSet<object>();
	/** By `provider/id`, the timeout of each model that let a whole request pass in silence. */
	readonly #silentModels = new Map<string, AIError.StreamTimeoutError>();

	constructor(settings: Settings) {
		this.#settings = settings;
	}

	/** Whether the limit passed: each request from here on fails without being sent. */
	get over(): boolean {
		return this.#ended.signal.aborted;
	}

	/** Whether the provider itself had sent the request again that failed last. */
	get providerRetried(): boolean {
		return this.#providerRetried;
	}

	/** What a loop that sends the pass's requests again reports to this limit, and learns from it. */
	retryOptions(): Required<Pick<OneshotRetryOptions, "providerRetried" | "onRetry">> {
		return {
			providerRetried: failure => this.#repeatedByProvider.has(failure),
			onRetry: info => {
				if (!info.fromRetryHint) this.countPause(info.delayMs);
			},
		};
	}

	/**
	 * Runs `work`, which asks providers, under `signal` and this limit; what the limit ends fails with its error. `work`
	 * reports a request that does not go through {@link complete} to the {@link RemoteRequest} it is given.
	 */
	async bound<T>(signal: AbortSignal, work: (signal: AbortSignal, request: RemoteRequest) => Promise<T>): Promise<T> {
		const limit = this.#ended.signal;
		limit.throwIfAborted();
		const enter = this.#track();
		this.#providerRetried = false;
		try {
			return await work(AbortSignal.any([signal, limit]), {
				sent: () => enter("waiting"),
				answered: part => {
					enter("answering");
					if (part === "content") this.#restart();
				},
			});
		} catch (error) {
			if (!signal.aborted) limit.throwIfAborted();
			throw error;
		} finally {
			enter("ended");
		}
	}

	/**
	 * Sends one model request with `send`, which passes the options on and hands over the events of a stream it reads.
	 * The request gives up a connection that does not come up. A model that let a whole request pass in silence is not
	 * asked again, neither by its provider nor by a later method: what is left of the time belongs to the next model.
	 */
	async complete(
		model: Model,
		options: SimpleStreamOptions,
		send: (
			options: SimpleStreamOptions,
			onEvent: (event: AssistantMessageEvent) => void,
		) => Promise<AssistantMessage>,
	): Promise<AssistantMessage> {
		const key = `${model.provider}/${model.id}`;
		const alreadySilent = this.#silentModels.get(key);
		if (alreadySilent) {
			this.#noteFailure(alreadySilent, true);
			throw alreadySilent;
		}
		const silenceMs = requestSilenceMs(model, this.#settings);
		this.#limitMs = Math.max(this.#limitMs, silenceMs + NEXT_MODEL_MS);

		const enter = this.#track();
		const gaveUp = new AbortController();
		let begun = false;
		let repeated = false;
		let askedAt: number | undefined;
		let gotHeaders = false;
		const dispatched = () => {
			askedAt = performance.now();
			gotHeaders = false;
			enter("waiting");
		};
		const noteSilence = (status: number | undefined, failure: string | undefined) => {
			if (begun || askedAt === undefined || status !== undefined) return;
			if (!AIError.is(AIError.classify(failure), AIError.Flag.Timeout)) return;
			// A gateway that gives up on a server behind it was not silent: it says so sooner than the request's own
			// watchdog, which starts a moment before the request is sent, and the next attempt may go well.
			if (performance.now() - askedAt < (gotHeaders ? 0.9 * silenceMs : MIN_SILENCE_MS)) return;
			const timeout = new AIError.StreamTimeoutError(failure);
			this.#silentModels.set(key, timeout);
			gaveUp.abort(timeout);
		};
		try {
			const message = await send(
				{
					...options,
					signal: options.signal ? AbortSignal.any([options.signal, gaveUp.signal]) : gaveUp.signal,
					connectTimeoutMs: CONNECT_TIMEOUT_MS,
					beforeDispatch: () => {
						const held = options.beforeDispatch?.();
						return held ? held.then(dispatched) : dispatched();
					},
					onProviderRetry: (retry, retried) => {
						repeated = true;
						noteSilence(retry.status, retry.reason);
						// The provider answered this attempt, and its report does not tell a wait it asked for from any other.
						enter(retry.status === undefined ? "waiting" : "idle");
						options.onProviderRetry?.(retry, retried);
					},
					onResponse: (response, responder, signal) => {
						if (response.status < 400) {
							gotHeaders = true;
							enter("answering");
						}
						return options.onResponse?.(response, responder, signal);
					},
				},
				event => {
					// Providers open a stream with `start` before they connect.
					if (event.type === "start" || event.type === "error") return;
					begun = true;
					enter("answering");
					this.#restart();
				},
			);
			if (message.stopReason === "aborted") {
				if (!options.signal?.aborted) gaveUp.signal.throwIfAborted();
				else if (options.signal.reason === this.#ended.signal.reason) throw options.signal.reason;
			}
			if (message.stopReason === "error") {
				noteSilence(message.errorStatus, message.errorMessage);
				this.#noteFailure(message, repeated);
			} else if (message.stopReason !== "aborted") {
				this.#restart();
			}
			return message;
		} catch (error) {
			this.#noteFailure(error, repeated);
			throw error;
		} finally {
			enter("ended");
		}
	}

	/** Counts a pause of `delayMs` before a request is sent again. Not for a wait that the provider asked for. */
	countPause(delayMs: number): void {
		const enter = this.#track();
		enter("waiting");
		setTimeout(() => enter("ended"), delayMs).unref();
	}

	#noteFailure(failure: unknown, repeated: boolean): void {
		this.#providerRetried = repeated;
		if (repeated && typeof failure === "object" && failure !== null) this.#repeatedByProvider.add(failure);
	}

	/** The state of one request or pause; returns what changes it. */
	#track(): (next: RequestState) => void {
		let state: RequestState = "idle";
		return next => {
			if (next === state || state === "ended") return;
			this.#waiting += Number(next === "waiting") - Number(state === "waiting");
			this.#answering += Number(next === "answering") - Number(state === "answering");
			state = next;
			this.#count();
			if (this.#waiting + this.#answering > 0) {
				this.#stopListening ??= agentPauseGate.onChange(() => this.#count());
			} else {
				this.#stopListening?.();
				this.#stopListening = undefined;
			}
		};
	}

	/** Adds the time since the last call when it counted, and goes on as the requests and the pause gate stand now. */
	#count(): void {
		const now = performance.now();
		if (this.#countingSince !== undefined) this.#spentMs += now - this.#countingSince;
		clearTimeout(this.#timer);
		this.#countingSince = this.#waiting + this.#answering > 0 && !agentPauseGate.paused ? now : undefined;
		if (this.#answering > 0 || this.over) return;
		if (this.#spentMs >= this.#limitMs) this.#end();
		else if (this.#countingSince !== undefined) {
			this.#timer = setTimeout(() => this.#end(), Math.min(this.#limitMs - this.#spentMs, MAX_TIMER_MS));
		}
	}

	/** An answer came: the time without one starts again. */
	#restart(): void {
		this.#spentMs = 0;
		if (this.#countingSince !== undefined) this.#countingSince = performance.now();
	}

	#end(): void {
		this.#ended.abort(
			new AIError.StreamTimeoutError(`No model provider answered for ${formatDuration(this.#limitMs)}`),
		);
	}
}

/**
 * Sends one request over the session's side transport, under the limit of the automatic pass it belongs to, if any.
 * `admitAttempt` is asked where each attempt goes out: after the transport's holds (/pause), and again as its bytes go
 * out (`beforeWireDispatch`), past the awaits the transport runs between the two (the `PI_REQ_DEBUG` dump, lazy
 * loads). A throw refuses the attempt and is thrown from here; a refusal where the bytes go out also aborts the
 * request, as the agent loop's own refusal there does, so the provider does not send it again.
 */
export async function completeSideRequest(
	sideStreamFn: StreamFn,
	model: Model,
	context: Context,
	options: SimpleStreamOptions,
	silence: ProviderSilence | undefined,
	admitAttempt?: () => void,
): Promise<AssistantMessage> {
	let refusal: AbortController | undefined;
	if (admitAttempt) {
		const refused = new AbortController();
		refusal = refused;
		const next = options.beforeDispatch;
		const wire = options.beforeWireDispatch;
		options = {
			...options,
			signal: options.signal ? AbortSignal.any([options.signal, refused.signal]) : refused.signal,
			beforeDispatch: () => {
				const held = next?.();
				return held ? held.then(admitAttempt) : admitAttempt();
			},
			beforeWireDispatch: startsModelRequest => {
				try {
					admitAttempt();
				} catch (error) {
					refused.abort(error);
					throw error;
				}
				wire?.(startsModelRequest);
			},
		};
	}
	const message = silence
		? await silence.complete(model, options, async (observed, onEvent) => {
				const stream = await sideStreamFn(model, context, observed);
				for await (const event of stream) onEvent(event);
				return stream.result();
			})
		: await (await sideStreamFn(model, context, options)).result();
	refusal?.signal.throwIfAborted();
	return message;
}
