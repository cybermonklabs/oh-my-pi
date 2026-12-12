import { addModelCallGuard, type Model, ModelCallRefusedError } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";

/**
 * Whether a refusal closes `model`'s route: an OpenAI model, whichever provider serves it, and a
 * model whose family the catalog cannot tell (OpenAI's Daybreak models, a gateway's alias names),
 * which could be OpenAI. A model of a known other family stays open.
 */
export function closedByCyberPolicy(model: Pick<Model, "identity">): boolean {
	return model.identity.class === "openai" || model.identity.class === "unknown";
}

const HOLD_PREFIX = "OpenAI refused content of this session (cyber_policy); no request goes to ";

/** Why the process's model-call guard held a request to `model`. Names `cyber_policy`, so the error is not retried. */
export function cyberPolicyHoldMessage(model: Pick<Model, "provider" | "id">): string {
	return `${HOLD_PREFIX}${model.provider}/${model.id} or another OpenAI route until the refusal's cooldown ends.`;
}

function isHeldCall(link: unknown): boolean {
	if (link instanceof ModelCallRefusedError) return true;
	const text =
		link instanceof Error
			? link.message
			: typeof link === "object" && link !== null && "errorMessage" in link && typeof link.errorMessage === "string"
				? link.errorMessage
				: "";
	return text.startsWith(HOLD_PREFIX);
}

/**
 * Whether `outcome` is a refusal to record: OpenAI's own `cyber_policy` refusal. A call the hold itself
 * held names the code too (so nothing retries it), anywhere in its cause chain; recording it would start
 * the hold again after its cooldown ended, with no new refusal.
 */
export function isRecordableCyberPolicyRefusal(outcome: unknown): boolean {
	if (!AIError.isCyberPolicyRefusal(outcome)) return false;
	const seen = new Set<unknown>();
	for (let link: unknown = outcome; link !== undefined && link !== null && !seen.has(link);) {
		seen.add(link);
		if (isHeldCall(link)) return false;
		link = link instanceof Error ? link.cause : undefined;
	}
	return true;
}

/**
 * The surface a session tree shares. {@link CyberPolicyClosure} implements it for the root; a
 * subagent worker holds a remote implementation over the root's closure
 * (`thread/services/runtime-remote.ts`).
 */
export interface CyberPolicyClosureApi {
	/** Whether a refusal holds the routes closed. */
	readonly active: boolean;
	/** When the hold's cooldown ends (epoch ms), or undefined while no hold stands. */
	readonly endsAt: number | undefined;
	/** Whether a request to `model` must not be sent now. */
	isClosed(model: Pick<Model, "identity"> | undefined): boolean;
	/**
	 * Records a `cyber_policy` refusal: OpenAI refused, whichever route carried the request. Each refusal holds the
	 * routes for the cooldown from its own time; of two ends the later stands.
	 */
	record(): void;
	/** Calls `onChange` after the hold changes: it starts, its end moves later, or it ends; returns the unsubscribe. */
	onChange(onChange: () => void): () => void;
}

/** The cooldown a `cyber_policy` refusal holds the routes for unless set (`retry.cyberPolicyCooldownMs`): 1 h. */
export const DEFAULT_CYBER_POLICY_COOLDOWN_MS = 60 * 60 * 1000;

/** The longest delay a timer takes (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * After OpenAI refuses a request's content for cyber policy (`cyber_policy`), each copy of that
 * content sent again to OpenAI adds a refusal to the organization's record, and repeated refusals
 * can revoke its access. The closure holds every route {@link closedByCyberPolicy} closes for a
 * cooldown of fixed length (`retry.cyberPolicyCooldownMs`), as every fallback's failed model takes
 * one: the turn goes on on the next open route of its chain meanwhile, and once the cooldown ends
 * the next turn may return to OpenAI. Each refusal starts its own cooldown, so a refusal during the
 * hold (a request already in flight, another session's of the tree) holds the routes one cooldown
 * past it. Only its time ends it: no input, prompt or message does. The root session owns it; its
 * subagents share it. {@link installCyberPolicyGuard} enforces it at the process's model-call
 * checkpoint and records the refusals that checkpoint sees.
 */
export class CyberPolicyClosure implements CyberPolicyClosureApi {
	readonly #cooldownMs: () => number;
	readonly #now: () => number;
	#endsAt = 0;
	#expiry: Timer | undefined;
	readonly #listeners = new Set<() => void>();

	/**
	 * `cooldownMs` is read at each refusal it records. `now` is the clock the cooldown is measured
	 * on; the listeners hear of the cooldown's end on the process's own timers.
	 */
	constructor(cooldownMs: () => number = () => DEFAULT_CYBER_POLICY_COOLDOWN_MS, now: () => number = Date.now) {
		this.#cooldownMs = cooldownMs;
		this.#now = now;
	}

	get active(): boolean {
		return this.#now() < this.#endsAt;
	}

	get endsAt(): number | undefined {
		return this.active ? this.#endsAt : undefined;
	}

	isClosed(model: Pick<Model, "identity"> | undefined): boolean {
		return this.active && model !== undefined && closedByCyberPolicy(model);
	}

	record(): void {
		this.#holdUntil(this.#now() + Math.max(0, this.#cooldownMs()));
	}

	/**
	 * Takes up a hold a transcript recorded (a session resumed after a restart): the routes stay closed
	 * until `endsAt`, the end the refusal set, unless the hold that stands ends later.
	 */
	restore(endsAt: number): void {
		if (endsAt <= this.#now()) return;
		this.#holdUntil(endsAt);
	}

	/** Moves the hold's end to `endsAt` unless it ends as late or later, and tells the listeners. */
	#holdUntil(endsAt: number): void {
		if (endsAt <= this.#endsAt) return;
		this.#endsAt = endsAt;
		this.#scheduleExpiry();
		this.#notify();
	}

	/**
	 * Tells the listeners when the cooldown ends. A timer waits at most {@link MAX_TIMER_MS}, so a
	 * longer cooldown takes as many timers as it needs, each started where the last ended.
	 * Unref'd: a cooldown that ends after the process does needs no one told.
	 */
	#scheduleExpiry(): void {
		clearTimeout(this.#expiry);
		const remainingMs = this.#endsAt - this.#now();
		this.#expiry = setTimeout(
			() => {
				this.#expiry = undefined;
				if (this.active) this.#scheduleExpiry();
				else this.#notify();
			},
			Math.min(Math.max(0, remainingMs), MAX_TIMER_MS),
		);
		this.#expiry.unref();
	}

	onChange(onChange: () => void): () => void {
		this.#listeners.add(onChange);
		return () => {
			this.#listeners.delete(onChange);
		};
	}

	#notify(): void {
		for (const listener of Array.from(this.#listeners)) listener();
	}
}

const installed = new Map<CyberPolicyClosureApi, { holders: number; remove: () => void }>();

/**
 * Enforces `closure` at the process's model-call checkpoint (`addModelCallGuard` in pi-ai), which every
 * model call passes: while the closure holds, a request to a closed route is held (an error naming
 * `cyber_policy`, no request sent), whichever caller makes it, a run already in flight included. Every
 * `cyber_policy` refusal a call meets is recorded. One guard per closure, however many sessions of
 * the tree hold it; returns the release.
 *
 * The closure is the guard's scope: a session enters it for its agent's runs and its own work
 * (`runInModelCallScope`), so the guard sees that tree's calls and the calls made outside every
 * scope, never another tree's. A call outside every scope (a host's own call outside any session)
 * is held while any tree's closure holds, and its refusal closes every tree's routes: in a process
 * that runs several session trees (an SDK host, an ACP agent, a server), that errs toward sending
 * nothing.
 */
export function installCyberPolicyGuard(closure: CyberPolicyClosureApi): () => void {
	let entry = installed.get(closure);
	if (!entry) {
		const remove = addModelCallGuard(
			{
				refuse: model => (closure.isClosed(model) ? cyberPolicyHoldMessage(model) : undefined),
				settled: (_model, outcome) => {
					if (isRecordableCyberPolicyRefusal(outcome)) closure.record();
				},
			},
			closure,
		);
		entry = { holders: 0, remove };
		installed.set(closure, entry);
	}
	entry.holders++;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const current = installed.get(closure);
		if (!current || --current.holders > 0) return;
		current.remove();
		installed.delete(closure);
	};
}
