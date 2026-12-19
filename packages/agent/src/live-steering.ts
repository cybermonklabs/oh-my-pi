/**
 * Agent side of provider live steering ({@link LiveSteering}).
 *
 * A provider that can put user input into the response it is streaming (OpenAI
 * Responses `response.steer`) pulls queued steering through a
 * {@link LiveSteeringChannel}. The loop records what the provider accepted right
 * after that response, so the transcript matches what the model saw; anything
 * it declined is injected at the next boundary like ordinary steering. Steering
 * whose submission the request's dispatch hold refused stays queued too, and
 * the queue is told of it ({@link LiveSteeringQueue.onRefused}): the refusal
 * ended the request, and only a later explicit request may take that steering.
 */
import type { LiveSteerClaim, LiveSteering, UserMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentMessage, InputMessageReplacements } from "./types";

interface PreparedLiveSteering {
	messages: UserMessage[];
	replacements?: InputMessageReplacements;
}

/** Steering-queue access for one provider call, supplied by the agent loop. */
export interface LiveSteeringQueue {
	/** Resolves once steering is queued or `signal` aborts; never consumes. */
	wait(signal: AbortSignal): Promise<void>;
	/** Dequeues the next steering batch. */
	take(signal: AbortSignal): Promise<AgentMessage[]>;
	/** Marks the original messages sent, independently of acknowledgment. */
	onSent?(messages: readonly AgentMessage[]): void;
	/** Told the original messages of a claim the provider accepted: the server owns that input from then on. */
	onAccepted?(messages: readonly AgentMessage[]): void;
	/**
	 * Told that the request's dispatch hold refused the submission of steering: `claimed` holds the originals the
	 * provider had claimed for it, and is empty when the hold refused before any claim, while the steering still waited
	 * in the queue. The refusal ended the request.
	 */
	onRefused?(claimed: readonly AgentMessage[]): void;
	/**
	 * Provider view of `messages` appended to the in-flight call's context, or
	 * `undefined` when that view is not purely user messages.
	 */
	toProvider(messages: AgentMessage[], signal: AbortSignal): Promise<PreparedLiveSteering | undefined>;
}

/** One provider call's {@link LiveSteering} source. */
export class LiveSteeringChannel implements LiveSteering {
	/** Steering the provider delivered into the in-flight response, in queue order. */
	readonly accepted: AgentMessage[] = [];
	/** Exact companion edits included in accepted claims; rejected claims leave these untouched. */
	acceptedReplacements?: Map<AgentMessage, readonly AgentMessage[]>;
	/** Steering taken from the queue but not delivered; always queued after {@link accepted}. */
	readonly deferred: AgentMessage[] = [];
	readonly #queue: LiveSteeringQueue;

	constructor(queue: LiveSteeringQueue) {
		this.#queue = queue;
	}

	wait(signal: AbortSignal): Promise<void> {
		// Once input is deferred, later input must follow it at the boundary;
		// delivering it live would reorder the user's messages.
		if (this.deferred.length === 0) return this.#queue.wait(signal);
		if (signal.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => resolve(), { once: true });
		return promise;
	}

	refuse(): void {
		this.#queue.onRefused?.([]);
	}

	async claim(signal: AbortSignal): Promise<LiveSteerClaim | undefined> {
		if (this.deferred.length > 0 || signal.aborted) return undefined;
		let messages: AgentMessage[];
		try {
			messages = await this.#queue.take(signal);
		} catch (error) {
			// The queue restores what it could not hand over.
			logger.debug("Live steering dequeue failed", { error });
			return undefined;
		}
		if (messages.length === 0) return undefined;
		let provider: PreparedLiveSteering | undefined;
		try {
			provider = await this.#queue.toProvider(messages, signal);
		} catch (error) {
			logger.debug("Live steering conversion failed", { error });
		}
		if (!provider) {
			this.deferred.push(...messages);
			return undefined;
		}
		let settled = false;
		const reject = (): void => {
			if (settled) return;
			settled = true;
			this.deferred.push(...messages);
		};
		return {
			messages: provider.messages,
			markSent: () => this.#queue.onSent?.(messages),
			accept: () => {
				if (settled) return;
				settled = true;
				this.accepted.push(...messages);
				this.#queue.onAccepted?.(messages);
				if (provider.replacements) {
					const accepted = (this.acceptedReplacements ??= new Map());
					for (const [original, replacement] of provider.replacements) accepted.set(original, replacement);
				}
			},
			reject,
			refuse: () => {
				if (settled) return;
				reject();
				this.#queue.onRefused?.(messages);
			},
		};
	}
}
