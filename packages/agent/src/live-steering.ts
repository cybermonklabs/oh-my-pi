/**
 * Agent side of provider live steering ({@link LiveSteering}).
 *
 * A provider that can put user input into the response it is streaming (OpenAI
 * Responses `response.steer`) pulls queued steering through a
 * {@link LiveSteeringChannel}. The loop records what the provider accepted right
 * after that response, so the transcript matches what the model saw; anything
 * it declined is injected at the next boundary like ordinary steering.
 */
import type { LiveSteerClaim, LiveSteering, UserMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentMessage } from "./types";

/** Steering-queue access for one provider call, supplied by the agent loop. */
export interface LiveSteeringQueue {
	/** Resolves once steering is queued or `signal` aborts; never consumes. */
	wait(signal: AbortSignal): Promise<void>;
	/** Dequeues the next steering batch. */
	take(signal: AbortSignal): Promise<AgentMessage[]>;
	/** Marks the original messages sent, independently of acknowledgment. */
	onSent?(messages: readonly AgentMessage[]): void;
	/** Whether the host took `message` back before it went out (the loop config's `isInputWithdrawn`). */
	isWithdrawn?(message: AgentMessage): boolean;
	/**
	 * Told once the frame that carries `messages` is on the wire (or the provider accepted them without saying so):
	 * from here the host cannot take them back. Not told of a send the transport refused before writing it.
	 */
	onCommitted?(messages: readonly AgentMessage[]): void;
	/**
	 * Told when the provider refused `messages` after {@link onCommitted}: they go to the next request, and the host can
	 * take them back again.
	 */
	onReturned?(messages: readonly AgentMessage[]): void;
	/**
	 * Provider view of `messages` appended to the in-flight call's context, or
	 * `undefined` when that view is not purely user messages.
	 */
	toProvider(messages: AgentMessage[], signal: AbortSignal): Promise<UserMessage[] | undefined>;
}

/** One provider call's {@link LiveSteering} source. */
export class LiveSteeringChannel implements LiveSteering {
	/** Steering the provider delivered into the in-flight response, in queue order. */
	readonly accepted: AgentMessage[] = [];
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

	async claim(signal: AbortSignal): Promise<LiveSteerClaim | undefined> {
		if (this.deferred.length > 0 || signal.aborted) return undefined;
		let messages: AgentMessage[];
		try {
			messages = await this.#queue.take(signal);
		} catch (error) {
			// The queue restores what it could not hand over.
			logger.debug("Live steering dequeue failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
		if (messages.length === 0) return undefined;
		let providerMessages: UserMessage[] | undefined;
		try {
			providerMessages = await this.#queue.toProvider(messages, signal);
		} catch (error) {
			logger.debug("Live steering conversion failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		if (!providerMessages) {
			this.deferred.push(...messages);
			return undefined;
		}
		let settled = false;
		let committed = false;
		const onCommitted = () => {
			if (committed) return;
			committed = true;
			this.#queue.onCommitted?.(messages);
		};
		return {
			messages: providerMessages,
			// Only asks: the host keeps the input until the frame is written, so a send the transport refuses leaves it
			// withdrawable on its way to the next request.
			commit: () => !(this.#queue.isWithdrawn && messages.some(message => this.#queue.isWithdrawn?.(message))),
			markSent: () => {
				onCommitted();
				this.#queue.onSent?.(messages);
			},
			accept: () => {
				if (settled) return;
				settled = true;
				onCommitted();
				this.accepted.push(...messages);
			},
			reject: () => {
				if (settled) return;
				settled = true;
				this.deferred.push(...messages);
				// Written but refused: the model never read it, so it is the host's to withdraw again.
				if (committed) this.#queue.onReturned?.(messages);
			},
		};
	}
}
