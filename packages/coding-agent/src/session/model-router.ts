/**
 * The model router: the one place that chooses the model a session's next request goes to.
 *
 * Every place that sets a session's model asks it: a turn's start (a prompt, a turn an extension
 * starts, an IRC wake, an idle delivery), the walk after a failed request and its Fireworks Fast to
 * Standard step (`turn-recovery.ts`), the switch off a route the `cyber_policy` hold closed, the
 * usage and missing-credential switches before a model call, startup on a model, a configured chain
 * or an explicit list (`sdk.ts`), the advisor (`session-advisors.ts`), and an extension's switch
 * (`ctx.models.recordFallback`, `ctx.models.cooldownUntil`). A task subagent's preflight leaves the
 * choice to the child's startup (`resolveModelOverrideWithAuthFallback`), and a resume reads the
 * saved default, which keeps the model's `@upstream` route (`formatModelStringWithRouting`).
 *
 * What it records. {@link ModelRouter.recordFailure} cools a route after a failure that starts a walk,
 * whatever the failure and whichever way the walk goes: the route is the model's `provider/id` with
 * its `@upstream` route (`formatModelStringWithRouting`), and the record keeps the cause and the
 * deadline. Of two deadlines of one route the later stands, so no record shortens a cooldown another
 * session or a provider's longer hint set. The record is the process's one model registry: a task
 * subagent on its root's thread shares the root's registry, and one in a worker thread reads a mirror
 * of it that forwards each write to the root's registry and receives the root's whole record after
 * each change (`ModelRegistry.suppressSelector`), so a failure in either cools the route for both.
 * OpenAI's `cyber_policy` refusal cools every OpenAI route, and every route whose family the catalog
 * cannot tell, for `retry.cyberPolicyCooldownMs` (the session tree's closure, `cyber-policy-closure.ts`,
 * which a subagent shares with its root, in a worker thread too). A cooldown ends at its deadline and
 * only then: no prompt, message, daemon prompt, compaction or other input ends one. Only a person's
 * explicit choice of a model clears that model's own cooldown (`ModelControls`), since nothing
 * overrides it.
 *
 * What it answers. A path hands {@link ModelRouter.choose} its candidates in its order. The router
 * takes the first that is not cooling, honours the effort cap, passes the path's own tests (a context
 * that fits, a route the advisor's batch already failed) and has a key, read under the turn's abort
 * signal (a `!command` key too: an abort ends the wait for it at once). It gives one answer:
 * - `model`: the candidate the next request goes to, with its key;
 * - `wait`: every candidate the path may take is cooling, and the soonest cooldown ends within
 *   `retry.maxDelayMs` (0 turns that ceiling off, as for every retry wait); {@link ModelRouter.route}
 *   waits for it and chooses again;
 * - `blocked`: the soonest cooldown ends past `retry.maxDelayMs`: the turn ends with
 *   {@link ModelCooldownError}'s text, which names that cooldown and its end, and sends nothing;
 * - `none`: no candidate can serve and none is cooling;
 * - `superseded`: a person chose a model, or another step moved the session, while the router read a
 *   key or waited (`stillCurrent`): the session stays where it is now;
 * - `aborted`: the turn's signal fired.
 *
 * {@link ModelRouter.turnStart} orders a turn's start: the session's own model (its saved default,
 * never a fallback) and the models before the one in use that the session stepped down from, in that
 * order, as a return once their cooldown has ended; else the model in use while it is not cooling;
 * else the first model of its chains, from their start, that is not; else, when one of those is
 * cooling too, the wait for the soonest cooldown, its own included; with none cooling (none can serve
 * for another reason), the model in use. A person's choice leaves no return to take, so no return
 * undoes it.
 *
 * What it takes from LiteLLM's Router (https://docs.litellm.ai/docs/routing): a cooldown per
 * deployment (here per route, `cooldown_time`), ordered fallbacks (`fallbacks`, here the session's
 * chain, a content-policy refusal included, as `content_policy_fallbacks`), and the return to the
 * first deployment once its cooldown ends. What it does not take: `allowed_fails`, which cools a
 * deployment only after that many failures in a minute because LiteLLM spreads one stream of requests
 * over a pool; here the retry policy has already retried the same model by its own rules before a walk
 * starts (which errors start one is sami's rule, unchanged), so the failure that starts the walk cools
 * the route. Nor its load balancing between deployments (`routing_strategy`): a chain is an order of
 * preference, not a pool. Nor a wait without a bound: a turn waits only as long as `retry.maxDelayMs`
 * lets any retry wait, and past it ends, so its caller (Legion's daemon) sends the task again.
 */
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import { calculateRateLimitBackoffMs, parseRateLimitReason } from "@oh-my-pi/pi-ai";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import { sleepLong } from "@oh-my-pi/pi-utils";
import { type ModelRegistry, probeModelApiKey } from "../config/model-registry";
import { formatModelStringWithRouting } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { type CyberPolicyClosureApi, isRecordableCyberPolicyRefusal } from "./cyber-policy-closure";
import { cfgRetry, cfgRetryCyberPolicyCooldownMs } from "./settings";

/** The cooldown of a failure that states no time and whose text names no known limit: 5 minutes. */
export const DEFAULT_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * The wait before reading the cooldowns again when the soonest one has ended but its route still
 * reads as held (a subagent's mirror of the cyber_policy hold hears of its end a moment after the
 * timer that ends it): a real timer, so the wait yields to the event loop.
 */
const EXPIRED_COOLDOWN_RECHECK_MS = 25;

/** Why a route cools. */
export type RouteFailureCause = "error" | "usage" | "credential" | "cyber_policy" | "extension";

/** A failure {@link ModelRouter.recordFailure} records. */
export interface RouteFailure {
	cause: RouteFailureCause;
	/** When the cooldown ends (epoch ms); else `retryAfterMs` from now; else the backoff `errorMessage` reads as. */
	untilMs?: number;
	retryAfterMs?: number;
	errorMessage?: string;
}

/** A model a path may send the next request to, and the spelling (a chain entry) that named it. */
export interface RouteCandidate {
	model: Model;
	spelling?: string;
}

/** A running cooldown: its route, its end (epoch ms) and its cause. */
export interface CoolingRoute {
	route: string;
	untilMs: number;
	cause: string | undefined;
}

export type RouteAnswer<T extends RouteCandidate> =
	| { kind: "model"; candidate: T; apiKey: string | undefined }
	| { kind: "wait"; cooling: CoolingRoute }
	| { kind: "blocked"; cooling: CoolingRoute }
	| { kind: "none" }
	| { kind: "superseded" }
	| { kind: "aborted" };

/** What a path asks the router: see the module's doc comment. */
export interface RouteRequest<T extends RouteCandidate> {
	/** The candidates, in the path's order. */
	candidates: Iterable<T>;
	/** The turn's abort signal: it ends every key read and every wait. */
	signal?: AbortSignal;
	/** The session's effort cap: a candidate with no effort at or under it is passed over. */
	ceiling?: Effort;
	/** Passes over a candidate before its cooldown is read: it neither serves nor counts for the wait. */
	excludes?(candidate: T): boolean;
	/** The path's own tests of a candidate that is not cooling, before its key is read. */
	admits?(candidate: T): boolean | Promise<boolean>;
	/** Reads a candidate's key; by default the registry's key for the session. `false` reads none. */
	key?: false | ((candidate: T, signal: AbortSignal | undefined) => Promise<string | undefined>);
	/** False once a person chose a model, or another step moved the session, since the request began. */
	stillCurrent?(): boolean;
}

/** What {@link ModelRouter.turnStart} is asked. */
export interface TurnStartRequest<T extends RouteCandidate> extends Omit<RouteRequest<T>, "candidates"> {
	/** The model in use. */
	current: T;
	/**
	 * The session's own model, then the models before `current` it stepped down from; empty off a
	 * fallback. A return takes none of the path's tests (`excludes`, `admits`): its context is fitted
	 * after the move, as a prompt's is.
	 */
	returnTo: readonly T[];
	/** The other models of the session's chains, from their start: the path's tests apply to them. */
	chain: readonly T[];
}

/** A turn ends with this when it cannot wait for the soonest cooldown: it names that cooldown and its end. */
export class ModelCooldownError extends Error {
	readonly cooling: CoolingRoute;
	constructor(cooling: CoolingRoute, boundMs: number) {
		super(describeCooldown(cooling, boundMs));
		this.name = "ModelCooldownError";
		this.cooling = cooling;
	}
}

/** The text a turn that cannot wait for `cooling` ends with. */
export function describeCooldown(cooling: CoolingRoute, boundMs: number): string {
	const cause = cooling.cause ? ` (${cooling.cause})` : "";
	return `Every model this turn can use is cooling; the soonest, ${cooling.route}${cause}, cools until ${new Date(cooling.untilMs).toISOString()}, past retry.maxDelayMs (${boundMs}ms), so the turn ends without a request.`;
}

/** Waits for `promise`, or for `signal` to fire (then undefined); the promise's own failure reads as undefined. */
async function abortable<V>(promise: Promise<V>, signal: AbortSignal | undefined): Promise<V | undefined> {
	const settled = promise.catch(() => undefined);
	if (!signal) return settled;
	if (signal.aborted) return undefined;
	const { promise: aborted, resolve } = Promise.withResolvers<undefined>();
	const onAbort = () => resolve(undefined);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([settled, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

const ABORTED = { kind: "aborted" } as const;
const SUPERSEDED = { kind: "superseded" } as const;
const NONE = { kind: "none" } as const;

export class ModelRouter {
	readonly #registry: ModelRegistry;
	readonly #settings: Settings;
	readonly #closure: () => CyberPolicyClosureApi | undefined;
	readonly #sessionId: () => string | undefined;

	constructor(deps: {
		registry: ModelRegistry;
		settings: Settings;
		/** The session tree's cyber_policy hold. */
		closure?: () => CyberPolicyClosureApi | undefined;
		/** The session id keys resolve for (session-sticky accounts). */
		sessionId?: () => string | undefined;
	}) {
		this.#registry = deps.registry;
		this.#settings = deps.settings;
		this.#closure = deps.closure ?? (() => undefined);
		this.#sessionId = deps.sessionId ?? (() => undefined);
	}

	/**
	 * Cools `route` (a model, or the spelling that named it) after a failure and returns the cooldown's
	 * end: `failure.untilMs`, else `retryAfterMs` from now, else the backoff the error text reads as
	 * (5 minutes for a text that names no known limit), and never before a deadline the route has
	 * already.
	 */
	recordFailure(route: Model | string, failure: RouteFailure): number {
		const key = typeof route === "string" ? route : formatModelStringWithRouting(route);
		const untilMs = failure.untilMs ?? Date.now() + this.#cooldownMs(failure);
		const existing = this.#registry.selectorSuppressedUntil(key);
		if (existing !== undefined && existing >= untilMs) return existing;
		this.#registry.suppressSelector(key, untilMs, this.#describeCause(failure));
		return untilMs;
	}

	/**
	 * Starts the session tree's hold on every OpenAI route, and every route whose family the catalog
	 * cannot tell, for `retry.cyberPolicyCooldownMs`, on OpenAI's own `cyber_policy` refusal (`failure`,
	 * a failed message or a thrown error). A call the hold itself held names the code too, and is no
	 * new refusal.
	 */
	recordCyberPolicyRefusal(failure: unknown): void {
		if (isRecordableCyberPolicyRefusal(failure)) this.#closure()?.record();
	}

	#cooldownMs(failure: RouteFailure): number {
		if (failure.retryAfterMs !== undefined && failure.retryAfterMs > 0) return failure.retryAfterMs;
		const reason = parseRateLimitReason(failure.errorMessage ?? "");
		return reason === "UNKNOWN" ? DEFAULT_FAILURE_COOLDOWN_MS : calculateRateLimitBackoffMs(reason);
	}

	#describeCause(failure: RouteFailure): string {
		const text = failure.errorMessage?.trim();
		return text ? `${failure.cause}: ${text.length > 160 ? `${text.slice(0, 157)}...` : text}` : failure.cause;
	}

	/**
	 * The running cooldown of `model` (and of `spelling`, a chain entry that names it): the later of
	 * the registry's deadline for either key and, while the cyber_policy hold closes `model`, the
	 * hold's end. Undefined while none runs.
	 */
	cooldown(model: Model, spelling?: string): CoolingRoute | undefined {
		const route = formatModelStringWithRouting(model);
		let cooling: CoolingRoute | undefined;
		for (const key of spelling !== undefined && spelling !== route ? [route, spelling] : [route]) {
			const untilMs = this.#registry.selectorSuppressedUntil(key);
			if (untilMs !== undefined && (!cooling || untilMs > cooling.untilMs)) {
				cooling = { route, untilMs, cause: this.#registry.selectorSuppression(key)?.cause };
			}
		}
		const closure = this.#closure();
		if (closure?.isClosed(model)) {
			// A subagent's mirror of the hold may not know its end yet: the hold lasts its full length then.
			const untilMs = closure.endsAt ?? Date.now() + cfgRetryCyberPolicyCooldownMs.get(this.#settings);
			if (!cooling || untilMs > cooling.untilMs) cooling = { route, untilMs, cause: "cyber_policy" };
		}
		return cooling;
	}

	/** Whether `model` (or `spelling`) cools now: a registry cooldown or the cyber_policy hold. */
	isCooling(model: Model, spelling?: string): boolean {
		return this.cooldown(model, spelling) !== undefined;
	}

	/** When the cooldown of `model` ends (epoch ms), or undefined while none runs. */
	cooldownUntil(model: Model, spelling?: string): number | undefined {
		return this.cooldown(model, spelling)?.untilMs;
	}

	/** How long a turn may wait for a cooling model: `retry.maxDelayMs`, or no bound when it is 0. */
	waitBoundMs(): number {
		const maxDelayMs = cfgRetry.get(this.#settings).maxDelayMs;
		return maxDelayMs > 0 ? maxDelayMs : Number.POSITIVE_INFINITY;
	}

	/** Reads `model`'s key for the session under `signal`: undefined when it has none, the read fails or `signal` fires. */
	readKey(model: Model, signal?: AbortSignal, providerSessionId?: string): Promise<string | undefined> {
		return abortable(
			probeModelApiKey(this.#registry, model, providerSessionId ?? this.#sessionId(), { signal }),
			signal,
		);
	}

	/** The one answer for `request`: see the module's doc comment. */
	async choose<T extends RouteCandidate>(request: RouteRequest<T>): Promise<RouteAnswer<T>> {
		const { signal } = request;
		let soonest: CoolingRoute | undefined;
		const noteCooling = (cooling: CoolingRoute | undefined): void => {
			if (cooling && (!soonest || cooling.untilMs < soonest.untilMs)) soonest = cooling;
		};
		for (const candidate of request.candidates) {
			if (signal?.aborted) return ABORTED;
			if (request.excludes?.(candidate)) continue;
			const cooling = this.cooldown(candidate.model, candidate.spelling);
			if (cooling) {
				noteCooling(cooling);
				continue;
			}
			if (request.ceiling !== undefined && !modelSupportsEffortCeiling(candidate.model, request.ceiling)) continue;
			if (request.admits && !(await request.admits(candidate))) {
				if (signal?.aborted) return ABORTED;
				if (request.stillCurrent && !request.stillCurrent()) return SUPERSEDED;
				continue;
			}
			let apiKey: string | undefined;
			if (request.key !== false) {
				apiKey = request.key
					? await abortable(request.key(candidate, signal), signal)
					: await this.readKey(candidate.model, signal);
				if (signal?.aborted) return ABORTED;
				if (request.stillCurrent && !request.stillCurrent()) return SUPERSEDED;
				if (!apiKey) continue;
			}
			return { kind: "model", candidate, apiKey };
		}
		if (!soonest) return NONE;
		return soonest.untilMs - Date.now() <= this.waitBoundMs()
			? { kind: "wait", cooling: soonest }
			: { kind: "blocked", cooling: soonest };
	}

	/** {@link choose}, waiting for each `wait` answer's cooldown and choosing again. */
	async route<T extends RouteCandidate>(request: RouteRequest<T>): Promise<Exclude<RouteAnswer<T>, { kind: "wait" }>> {
		for (;;) {
			const answer = await this.choose(request);
			if (answer.kind !== "wait") return answer;
			const waited = await this.#waitFor(answer.cooling, request);
			if (waited) return waited;
		}
	}

	/** The model a turn starts on: see the module's doc comment. */
	async turnStart<T extends RouteCandidate>(
		request: TurnStartRequest<T>,
	): Promise<Exclude<RouteAnswer<T>, { kind: "wait" }>> {
		for (;;) {
			if (request.returnTo.length > 0) {
				const { signal, ceiling, key, stillCurrent } = request;
				const back = await this.choose({ candidates: request.returnTo, signal, ceiling, key, stillCurrent });
				if (back.kind === "model" || back.kind === "aborted" || back.kind === "superseded") return back;
			}
			if (!this.isCooling(request.current.model, request.current.spelling)) {
				return { kind: "model", candidate: request.current, apiKey: undefined };
			}
			const next = await this.choose({ ...request, candidates: request.chain });
			// No model of its chains can serve and none is cooling: no wait can free one, so the turn
			// starts on the model in use.
			if (next.kind === "none") return { kind: "model", candidate: request.current, apiKey: undefined };
			if (next.kind !== "wait" && next.kind !== "blocked") return next;
			const own = this.cooldown(request.current.model, request.current.spelling);
			const soonest = own && own.untilMs < next.cooling.untilMs ? own : next.cooling;
			if (soonest.untilMs - Date.now() > this.waitBoundMs()) return { kind: "blocked", cooling: soonest };
			const waited = await this.#waitFor(soonest, request);
			if (waited) return waited;
		}
	}

	/** Sleeps until `cooling` ends; the answer to give when the wait ended the request, else undefined. */
	async #waitFor(
		cooling: CoolingRoute,
		request: Pick<RouteRequest<RouteCandidate>, "signal" | "stillCurrent">,
	): Promise<typeof ABORTED | typeof SUPERSEDED | undefined> {
		await this.waitUntil(cooling.untilMs, request.signal);
		if (request.signal?.aborted) return ABORTED;
		if (request.stillCurrent && !request.stillCurrent()) return SUPERSEDED;
		return undefined;
	}

	/** Sleeps until `untilMs`, or for a short recheck when it has passed; `signal` ends the sleep. */
	async waitUntil(untilMs: number, signal: AbortSignal | undefined): Promise<void> {
		const delayMs = untilMs - Date.now();
		await sleepLong(delayMs > 0 ? delayMs : EXPIRED_COOLDOWN_RECHECK_MS, signal).catch(() => {});
	}
}
