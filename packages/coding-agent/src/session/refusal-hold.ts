import type { AgentMessage } from "@oh-my-pi/pi-agent-core";

/** What a {@link RefusalHold} asks of the session that owns the held input. */
interface RefusalHoldHost {
	/** Refusals the agent accepted so far (`Agent.refusalGeneration`), in a run or in a dequeue before any run. */
	agentRefusals(): number;
	/** Hold `messages` under hold generation `generation`, where they still wait. */
	holdAgain(messages: readonly AgentMessage[], generation: number): void;
	/** Whether `message` still waits to be sent: queued, or pending for the next turn. */
	isQueued(message: AgentMessage): boolean;
}

/** Where input entered the session ({@link RefusalHold.enqueue}): explicit, its own run's, or automatic. */
type HoldAuthority = "explicit" | "own" | undefined;

/** The stamp explicit items queued together share: their entry generation. */
interface Binding {
	readonly generation: number;
	readonly messages: readonly AgentMessage[];
}

/**
 * @internal The hold accepted refusals put on automatic work, and the explicit requests that end it. Only AgentSession
 * constructs it.
 *
 * One hold generation counts every accepted refusal: the agent's (`Agent.refusalGeneration`: a run's, a dequeue's or a
 * queued preparation's) and the session's own setup refusals the agent never sees ({@link refuse}: a usage check or
 * memory publication outside a run, the cost cap). What a refusal holds records its hold generation; the agent records
 * its withheld input on its own scale, which {@link agentScale} maps a hold generation onto.
 *
 * Held input travels only inside a request that holds an explicit item stamped at or after its hold generation, after
 * that item; the session puts it there before the request goes out, and it is held again if the request is not
 * accepted. This module keeps the generation, the stamps, the control item of an explicit continue or retry, automatic
 * input still waiting unheld, and whether the hold stands.
 */
export class RefusalHold {
	readonly #host: RefusalHoldHost;
	/** The latest entry generation an accepted explicit request ended the hold for. */
	#releasedThrough = 0;
	/** Queued explicit items and their stamp. */
	readonly #bindings = new WeakMap<AgentMessage, Binding>();
	/** The control item of the explicit continue or retry whose claim is under way. */
	#claim: { readonly generation: number } | undefined;
	/** Automatic items waiting unheld, each with the latest refusal when they began to wait. */
	readonly #automatic = new Map<AgentMessage, number>();
	/** The agent's refusal count at each session refusal, in order. */
	readonly #sessionRefusals: number[] = [];

	constructor(host: RefusalHoldHost) {
		this.#host = host;
	}

	/** Every refusal accepted so far, the agent's and the session's. */
	get generation(): number {
		return this.#host.agentRefusals() + this.#sessionRefusals.length;
	}

	/** Model event `refusal` from a session source the agent never sees. Returns its hold generation. */
	refuse(): number {
		this.#sessionRefusals.push(this.#host.agentRefusals());
		return this.generation;
	}

	/**
	 * The value the agent records for what hold generation `generation` holds (`Agent.withholdQueuedMessages`,
	 * `Agent.releaseWithheldQueuedMessages`). An agent refusal keeps its own number; the `k`-th session refusal after the
	 * agent's `a`-th maps to `a + 1 - 2^-k`, between `a` and `a + 1`, so the agent's order matches the hold order.
	 */
	agentScale(generation: number): number {
		let agent = 0;
		let sessionAfter = 0;
		let next = 0;
		for (let step = 0; step < generation; step++) {
			if (next < this.#sessionRefusals.length && this.#sessionRefusals[next] === agent) {
				next++;
				sessionAfter++;
			} else {
				agent++;
				sessionAfter = 0;
			}
		}
		return sessionAfter === 0 ? agent : agent + 1 - 2 ** -sessionAfter;
	}

	/** Model state `holding`: a refusal accepted after the last accepted explicit request that ended the hold. */
	get inForce(): boolean {
		this.#refusalsSince();
		return this.generation > this.#releasedThrough;
	}

	/** Model event `entry`: the generation a request records at its public entry, before any await. */
	stamp(): number {
		return this.generation;
	}

	/**
	 * Model event `enqueue`: `messages` entered at `entryGeneration` wait in a queue. Explicit items share one stamp;
	 * automatic items are held at once while the hold stands, and otherwise wait for the next refusal to hold them.
	 */
	enqueue(messages: readonly AgentMessage[], authority: HoldAuthority, entryGeneration: number): void {
		if (messages.length === 0) return;
		if (authority === "explicit") {
			const binding: Binding = { generation: entryGeneration, messages };
			for (const message of messages) {
				const bound = this.#bindings.get(message);
				if (!bound || bound.generation < entryGeneration) this.#bindings.set(message, binding);
			}
		} else if (authority === undefined) {
			if (this.inForce) {
				this.#host.holdAgain(messages, Math.max(entryGeneration, this.#releasedThrough + 1));
			} else {
				const latest = this.generation;
				for (const message of messages) this.#automatic.set(message, latest);
			}
		}
	}

	/**
	 * The entry generation a request carrying `messages` may carry held input up to: the latest stamp among its explicit
	 * items, or none without one. `companions` are held input the request carries, whose own stamps are spent.
	 */
	carrierGeneration(messages: readonly AgentMessage[], companions?: ReadonlySet<AgentMessage>): number | undefined {
		let generation: number | undefined;
		for (const message of messages) {
			if (companions?.has(message)) continue;
			const binding = this.#bindings.get(message);
			if (binding && (generation === undefined || binding.generation > generation)) generation = binding.generation;
		}
		return generation;
	}

	/** Whether `message` carries an explicit stamp no request has taken yet. */
	isStamped(message: AgentMessage): boolean {
		return this.#bindings.has(message);
	}

	/** Model event `claim` with a control: the explicit continue or retry stamped at `generation` claims the agent. */
	claim(generation: number): () => void {
		const claim = { generation };
		this.#claim = claim;
		return () => {
			if (this.#claim === claim) this.#claim = undefined;
		};
	}

	/** The control item of the claim under way, until its run's first request is accepted. */
	get claimGeneration(): number | undefined {
		return this.#claim?.generation;
	}

	/**
	 * Model event `take`: a request carrying `messages` was accepted (its provider stream started, or the provider
	 * accepted them as live steering). The claim's control and the stamps of its explicit items are spent. An explicit
	 * owner that entered after the latest refusal ends the hold: one of the request's own, or `deferredOwner`, the live
	 * frame whose deferred carry this request completes; unless held input the request may carry is still on its way
	 * (`keepsHold`, a live frame deferring its carry to its run's next request). `companions` are held input the request
	 * carried. A `live` frame is no request of its own: the control stays reserved for the request that claimed it.
	 * Returns the latest stamp the request took.
	 */
	inputSent(
		messages: readonly AgentMessage[],
		companions?: ReadonlySet<AgentMessage>,
		keepsHold = false,
		deferredOwner?: number,
		live = false,
	): number | undefined {
		for (const message of messages) this.#automatic.delete(message);
		let taken = live ? undefined : this.#claim?.generation;
		if (!live) this.#claim = undefined;
		for (const message of messages) {
			const binding = this.#bindings.get(message);
			if (!binding) continue;
			for (const item of binding.messages) this.#bindings.delete(item);
			if (companions?.has(message)) continue;
			if (taken === undefined || binding.generation > taken) taken = binding.generation;
		}
		const owner = Math.max(taken ?? 0, deferredOwner ?? 0);
		if (!keepsHold && owner > this.#releasedThrough) this.#releasedThrough = owner;
		return taken;
	}

	/** Model event `fold` with `record`: records kept in the transcript without a send spend their stamp. */
	consume(messages: readonly AgentMessage[]): void {
		for (const message of messages) {
			this.#bindings.delete(message);
			this.#automatic.delete(message);
		}
	}

	/**
	 * Model event `refusal`, applied at the next read since a refusal can be accepted where the session runs no code (a
	 * dequeue before any run): automatic items still waiting are held under the first refusal accepted while they
	 * waited.
	 */
	#refusalsSince(): void {
		if (this.#automatic.size === 0) return;
		const latest = this.generation;
		const held = new Map<number, AgentMessage[]>();
		for (const [message, since] of this.#automatic) {
			if (!this.#host.isQueued(message)) {
				this.#automatic.delete(message);
			} else if (latest > since) {
				this.#automatic.delete(message);
				const messages = held.get(since + 1);
				if (messages) messages.push(message);
				else held.set(since + 1, [message]);
			}
		}
		for (const [generation, messages] of held) this.#host.holdAgain(messages, generation);
	}
}
