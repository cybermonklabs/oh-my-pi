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
	return Math.max(
		getStreamFirstEventTimeoutMs(idleMs) ?? Number.POSITIVE_INFINITY,
		getOpenAIStreamFirstEventTimeoutMs(idleMs) || Number.POSITIVE_INFINITY,
	);
}

/**
 * The time an automatic compaction may go without an answer from any model provider: one limit over each request, each
 * pause before a request is sent again, and each method of the pass. An answer that begins starts the time again.
 * The time an answer takes, a wait the provider asked for, a wait for a request slot and a process pause do not count.
 *
 * The limit is the silence one request is allowed, and a minute for the next model. A model that reads a million
 * tokens is as silent as a dead one, so a shorter limit would end answers that were about to come.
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
	#providerRetried = false;
	/** By `provider/id`, the timeout of each model that let a whole request pass in silence. */
	readonly #silentModels = new Map<string, AIError.StreamTimeoutError>();

	constructor(settings: Settings) {
		this.#settings = settings;
	}

	/** Whether the limit passed: each request from here on fails without being sent. */
	get over(): boolean {
		return this.#ended.signal.aborted;
	}

	/** Whether the provider itself sent the latest request again after a failure. */
	get providerRetried(): boolean {
		return this.#providerRetried;
	}

	/** What a loop that sends the pass's requests again reports to this limit, and learns from it. */
	retryOptions(): Required<Pick<OneshotRetryOptions, "providerRetried" | "onRetry">> {
		return {
			providerRetried: () => this.#providerRetried,
			onRetry: info => {
				if (!info.fromRetryHint) this.countPause(info.delayMs);
			},
		};
	}

	/**
	 * Runs `work`, which asks providers, under `signal` and this limit; what the limit ends fails with its error. `work`
	 * calls `sent` before a request that does not go through {@link complete}: its answer is not seen, so the time
	 * counts until `work` ends.
	 */
	async bound<T>(signal: AbortSignal, work: (signal: AbortSignal, sent: () => void) => Promise<T>): Promise<T> {
		const limit = this.#ended.signal;
		limit.throwIfAborted();
		const enter = this.#track();
		this.#providerRetried = false;
		try {
			return await work(AbortSignal.any([signal, limit]), () => enter("waiting"));
		} catch (error) {
			if (!signal.aborted) limit.throwIfAborted();
			throw error;
		} finally {
			enter(undefined);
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
		this.#providerRetried = alreadySilent !== undefined;
		if (alreadySilent) throw alreadySilent;
		this.#limitMs = Math.max(this.#limitMs, requestSilenceMs(model, this.#settings) + NEXT_MODEL_MS);

		const enter = this.#track();
		const gaveUp = new AbortController();
		let begun = false;
		let askedAt: number | undefined;
		let lastSignAt: number | undefined;
		const sign = () => {
			enter("answering");
			lastSignAt = performance.now();
		};
		// Headers, or a part of an answer, and then nothing until the attempt failed is silence too.
		const spendSilentEnd = () => {
			if (lastSignAt !== undefined) this.#spend(performance.now() - lastSignAt);
			lastSignAt = undefined;
		};
		const dispatched = () => {
			spendSilentEnd();
			askedAt = performance.now();
			enter("waiting");
		};
		const noteSilence = (status: number | undefined, failure: string | undefined) => {
			if (begun || askedAt === undefined || status !== undefined) return;
			if (!AIError.is(AIError.classify(failure), AIError.Flag.Timeout)) return;
			// A gateway reports the timeout of a server behind it at once, and the next attempt may go well.
			if (performance.now() - askedAt < MIN_SILENCE_MS) return;
			const timeout = new AIError.StreamTimeoutError(failure);
			this.#silentModels.set(key, timeout);
			gaveUp.abort(timeout);
		};
		const stopListening = agentPauseGate.onChange(() => this.#count());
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
						this.#providerRetried = true;
						// The provider answered this attempt, and its report does not tell a wait it asked for from any other.
						if (retry.status !== undefined) enter(undefined);
						noteSilence(retry.status, retry.reason);
						options.onProviderRetry?.(retry, retried);
					},
					onResponse: (response, responder, signal) => {
						if (response.status < 400) sign();
						return options.onResponse?.(response, responder, signal);
					},
				},
				event => {
					// Providers open a stream with `start` before they connect.
					if (event.type === "start" || event.type === "error") return;
					begun = true;
					sign();
					this.#spentMs = 0;
				},
			);
			if (message.stopReason === "aborted") {
				if (!options.signal?.aborted) gaveUp.signal.throwIfAborted();
				else if (options.signal.reason === this.#ended.signal.reason) throw options.signal.reason;
			}
			if (message.stopReason === "error") {
				noteSilence(message.errorStatus, message.errorMessage);
			} else {
				lastSignAt = undefined;
				this.#spentMs = 0;
			}
			return message;
		} finally {
			enter(undefined);
			stopListening();
			spendSilentEnd();
		}
	}

	/** Counts a pause of `delayMs` before a request is sent again. Not for a wait that the provider asked for. */
	countPause(delayMs: number): void {
		const enter = this.#track();
		enter("waiting");
		setTimeout(() => enter(undefined), delayMs).unref();
	}

	/** The state of one request or pause; returns what changes it. */
	#track(): (next: "waiting" | "answering" | undefined) => void {
		let state: "waiting" | "answering" | undefined;
		return next => {
			if (next === state) return;
			this.#waiting += Number(next === "waiting") - Number(state === "waiting");
			this.#answering += Number(next === "answering") - Number(state === "answering");
			state = next;
			this.#count();
		};
	}

	/** Starts or stops the count, as the requests and the pause gate stand now. */
	#count(): void {
		const counting = !this.over && this.#waiting > 0 && this.#answering === 0 && !agentPauseGate.paused;
		if (counting === (this.#countingSince !== undefined)) return;
		if (this.#countingSince === undefined) {
			this.#countingSince = performance.now();
			const leftMs = Math.min(this.#limitMs - this.#spentMs, MAX_TIMER_MS);
			this.#timer = setTimeout(() => this.#end(), leftMs);
			return;
		}
		clearTimeout(this.#timer);
		const spentMs = performance.now() - this.#countingSince;
		this.#countingSince = undefined;
		this.#spend(spentMs);
	}

	#spend(ms: number): void {
		this.#spentMs += ms;
		if (this.#spentMs >= this.#limitMs) this.#end();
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
