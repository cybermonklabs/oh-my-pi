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
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	getOpenAIStreamFirstEventTimeoutMs,
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
} from "@oh-my-pi/pi-ai/utils/idle-iterator";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import { cfgProvidersStreamFirstEventTimeoutSeconds, cfgProvidersStreamIdleTimeoutSeconds } from "../settings";
import { CONNECT_TIMEOUT_MS } from "../settings-stream-fn";

/** What is left for the next model to begin its answer after one request kept silent for as long as it may. */
const NEXT_MODEL_MS = 60_000;
/** The silence every request is allowed by default (`PI_STREAM_FIRST_EVENT_TIMEOUT_MS`). */
const DEFAULT_REQUEST_SILENCE_MS = 300_000;
/** A request that timed out sooner was not silent: something answered for the model. */
const MIN_SILENCE_MS = 60_000;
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

/** One request as {@link ProviderSilence} follows it. */
interface FollowedRequest {
	/** The request's options, with the hooks that report to the count. */
	options: SimpleStreamOptions;
	onEvent: (event: AssistantMessageEvent) => void;
	/** Ends the request with its reply or the error it threw; only the first call counts. */
	end: (outcome: { reply: AssistantMessage } | { error: unknown }) => void;
}

/**
 * The time that may pass without an answer from any model provider: one limit over each request and each pause before a
 * request is sent again, of an automatic compaction through all its methods, or of a turn. An answer that begins starts
 * the time again. The time an answer takes, a wait the provider asked for, a wait for a request slot and a process
 * pause do not count.
 *
 * A turn names its limit ({@link stream}). A compaction's is the silence one request is allowed, and a minute for the
 * next model: a model that reads a million tokens is as silent as a dead one, so a shorter limit would end answers that
 * were about to come.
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
	#lastFailure: string | undefined;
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

	/** The error the limit ended with; undefined until it passed. */
	get endedBy(): Error | undefined {
		return this.#ended.signal.reason;
	}

	/** Why the request that failed last did, the limit's own end aside. */
	get lastFailure(): string | undefined {
		return this.#lastFailure;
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
	 * reports a request that goes through neither {@link complete} nor {@link stream}, or a pause that counts, to the
	 * {@link RemoteRequest} it is given.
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

		const gaveUp = new AbortController();
		const request = this.#follow(options, {
			cutAnswerCounts: true,
			onUnanswered: (failure, waitedMs, gotHeaders) => {
				if (!AIError.is(AIError.classify(failure), AIError.Flag.Timeout)) return;
				// A gateway that gives up on a server behind it was not silent: it says so sooner than the request's own
				// watchdog, which starts a moment before the request is sent, and the next attempt may go well.
				if (waitedMs < (gotHeaders ? 0.9 * silenceMs : MIN_SILENCE_MS)) return;
				const timeout = new AIError.StreamTimeoutError(failure);
				this.#silentModels.set(key, timeout);
				gaveUp.abort(timeout);
			},
		});
		try {
			const reply = await send(
				{
					...request.options,
					signal: options.signal ? AbortSignal.any([options.signal, gaveUp.signal]) : gaveUp.signal,
					connectTimeoutMs: CONNECT_TIMEOUT_MS,
				},
				request.onEvent,
			);
			if (reply.stopReason === "aborted") {
				if (!options.signal?.aborted) gaveUp.signal.throwIfAborted();
				else if (options.signal.reason === this.#ended.signal.reason) throw options.signal.reason;
			}
			request.end({ reply });
			return reply;
		} catch (error) {
			request.end({ error });
			throw error;
		}
	}

	/**
	 * Sends one request of a turn with `send`, under a limit of `limitMs` over all the turn's requests. What the limit
	 * ends is a failed request with the limit's error, and no aborted one. Unlike {@link complete} it asks a silent model
	 * again, as a turn does.
	 */
	stream(
		options: SimpleStreamOptions,
		limitMs: number,
		send: (options: SimpleStreamOptions) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
	): AssistantMessageEventStream | Promise<AssistantMessageEventStream> {
		this.#limitMs = limitMs;
		const limit = this.#ended.signal;
		const endedByLimit = (): boolean => limit.aborted && !options.signal?.aborted;
		// A cut answer can have run tools of ours before it fell silent (Cursor), and that time is no provider's.
		const request = this.#follow(options, { cutAnswerCounts: false });
		/** The reply as the turn gets it: in place of one the limit ended, a failed one that says so. */
		const settled = (reply: AssistantMessage): AssistantMessage => {
			if (!endedByLimit() || (reply.stopReason !== "aborted" && reply.stopReason !== "error")) {
				request.end({ reply });
				return reply;
			}
			request.end({ error: limit.reason });
			return {
				...reply,
				stopReason: "error",
				errorMessage: limit.reason.message,
				errorId: AIError.classify(limit.reason),
			};
		};
		const relay = (inner: AssistantMessageEventStream): AssistantMessageEventStream => {
			const out = new AssistantMessageEventStream();
			out.forwardLocalWorkFrom(inner);
			void (async () => {
				try {
					for await (const event of inner) {
						if (event.type === "done") {
							out.push({ ...event, message: settled(event.message) });
							return;
						}
						if (event.type === "error") {
							const error = settled(event.error);
							out.push({ type: "error", reason: error.stopReason === "aborted" ? "aborted" : "error", error });
							return;
						}
						request.onEvent(event);
						out.push(event);
					}
					out.end(settled(await inner.result()));
				} catch (error) {
					request.end({ error });
					out.fail(endedByLimit() ? limit.reason : error);
				} finally {
					out.forwardLocalWorkFrom(undefined);
				}
			})();
			return out;
		};
		const failed = (error: unknown): never => {
			request.end({ error });
			throw error;
		};
		try {
			const inner = send({
				...request.options,
				signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit,
			});
			return inner instanceof Promise ? inner.then(relay, failed) : relay(inner);
		} catch (error) {
			return failed(error);
		}
	}

	/** Follows one request from its first send to its end, through the attempts its provider makes. */
	#follow(
		options: SimpleStreamOptions,
		policy: {
			/** Whether the silence after a part of an answer counts when the attempt then fails. */
			cutAnswerCounts: boolean;
			/** Hears of an attempt that failed `waitedMs` after it was sent, without a status or a part of an answer. */
			onUnanswered?: (failure: string | undefined, waitedMs: number, gotHeaders: boolean) => void;
		},
	): FollowedRequest {
		const enter = this.#track();
		let begun = false;
		let repeated = false;
		let ended = false;
		let askedAt: number | undefined;
		let gotHeaders = false;
		/** Whether the attempt that runs has answered a part. */
		let answered = false;
		const dispatched = () => {
			askedAt = performance.now();
			gotHeaders = false;
			answered = false;
			enter("waiting");
		};
		const attemptFailed = (status: number | undefined, failure: string | undefined) => {
			this.#lastFailure = failure ?? this.#lastFailure;
			if (answered && !policy.cutAnswerCounts) this.#restart();
			if (begun || askedAt === undefined || status !== undefined) return;
			policy.onUnanswered?.(failure, performance.now() - askedAt, gotHeaders);
		};
		return {
			options: {
				...options,
				beforeDispatch: () => {
					const held = options.beforeDispatch?.();
					if (!held) return dispatched();
					// What holds an attempt can take its slot too, and it then waits for another: it counts from the send.
					enter("idle");
					return held;
				},
				beforeHttpAttempt: () => {
					options.beforeHttpAttempt?.();
					dispatched();
				},
				onProviderRetry: (retry, retried, requested) => {
					repeated = true;
					attemptFailed(retry.status, retry.reason);
					enter(requested ? "idle" : "waiting");
					options.onProviderRetry?.(retry, retried, requested);
				},
				onResponse: (response, responder, signal) => {
					if (response.status < 400) {
						gotHeaders = true;
						enter("answering");
					}
					return options.onResponse?.(response, responder, signal);
				},
			},
			onEvent: event => {
				// Providers open a stream with `start` before they connect.
				if (event.type === "start" || event.type === "error") return;
				begun = true;
				answered = true;
				enter("answering");
				this.#restart();
			},
			end: outcome => {
				if (ended) return;
				ended = true;
				if ("error" in outcome) {
					this.#noteFailure(outcome.error, repeated);
				} else if (outcome.reply.stopReason === "error") {
					attemptFailed(outcome.reply.errorStatus, outcome.reply.errorMessage);
					this.#noteFailure(outcome.reply, repeated);
				} else if (outcome.reply.stopReason !== "aborted" || (answered && !policy.cutAnswerCounts)) {
					// A request cancelled while it was silent had no answer.
					this.#restart();
				}
				enter("ended");
			},
		};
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
		this.#lastFailure = undefined;
		this.#spentMs = 0;
		if (this.#countingSince !== undefined) this.#countingSince = performance.now();
	}

	#end(): void {
		this.#ended.abort(
			new AIError.StreamTimeoutError(`No model provider answered for ${formatDuration(this.#limitMs)}`),
		);
	}
}

/** Sends one request over the session's side transport, under the limit of the automatic pass it belongs to, if any. */
export async function completeSideRequest(
	sideStreamFn: StreamFn,
	model: Model,
	context: Context,
	options: SimpleStreamOptions,
	silence: ProviderSilence | undefined,
): Promise<AssistantMessage> {
	if (!silence) return (await sideStreamFn(model, context, options)).result();
	return silence.complete(model, options, async (observed, onEvent) => {
		const stream = await sideStreamFn(model, context, observed);
		for await (const event of stream) onEvent(event);
		return stream.result();
	});
}
