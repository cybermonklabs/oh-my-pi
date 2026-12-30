/**
 * The model router: the one choice of the route that serves a session's run, and the one record of a failed route. An
 * advisor walks its own chain (`session-advisors.ts`) and shares the record.
 *
 * A session holds two models. The requested model is the one a person, an extension, prewalk, a plan
 * handoff, startup or a resume chose; only those write it. The serving route is the one a run's
 * requests go to; only this router's answer writes it: the agent's route hook, asked once per run
 * before the run's first request (`Agent.setRouteHook`), and the session's re-route after its
 * requested model changes while no run is going (`AgentSession`, {@link ModelRouter.chooseNow}). A
 * route stays fixed for its run: a switch inside a run would change the provider state, the prompt
 * cache key, the tools and the system prompt under it. A run whose next turn belongs on another route ends
 * at that turn's boundary, and the task goes on in a new run. The side requests of a session go to the route
 * that serves it.
 *
 * What it records. {@link ModelRouter.recordFailure} cools a route after a failure, at the one record
 * site of a session (its error handler, `turn-recovery.ts`) and for an extension
 * (`ctx.models.recordFailure`): the route is the model's `provider/id` with its `@upstream` route
 * (`formatModelStringWithRouting`), and the record keeps the kind of failure and the deadline, never the provider's
 * text: every session of the process reads it, and an error can echo the request that failed. Of two deadlines
 * of one route the later stands, in this thread and at the thread that owns the record
 * (`ModelRegistry.suppressSelector`), so no record shortens a cooldown another session or a provider's
 * longer hint set. A cooldown ends at its deadline and only then: no prompt, message,
 * daemon prompt, compaction, person's choice or other input ends one.
 *
 * A failure for which its session finds no other model holds that session never: its next prompt, and its resume,
 * go to the model. Where the provider stated the end, the record is walk-only (`RouteFailure.walkOnly`): a session
 * that asks for the model and serves on it passes over the record, and every other choice reads it as a cooldown
 * ({@link ModelRouter.cooldownOf}): a walk passes the model over as a fallback of another model, and a session that
 * serves on a fallback of it does not go back to it before the record ends. A cooldown that holds every request
 * stands over a walk-only one of the same route. Where no provider stated the end, it is a guess
 * (`RouteFailure`, `estimated`) that holds no session without another model, whichever session failed.
 *
 * A session whose context is past `retry.rateLimitFallbackMaxContextTokens` goes to no other model for a rate limit,
 * whichever session's request met it: the choice ends at the route it stands on (`RouteRequest.staysOnRateLimit`),
 * so a run goes on there and a new one waits for that route or ends as for a session without another model.
 *
 * What it answers. {@link ModelRouter.choose} takes the candidates in their order (the requested
 * model, then its chain) and answers the first that a host's test does not pass over (`excludes`),
 * whose effort fits the cap, that is not cooling, passes the host's own test (`admits`) and has a key,
 * read under the run's abort signal; a cooldown recorded while the key was read passes it over too:
 * - `model`: the candidate the run goes to, with its key;
 * - `wait`: every candidate the run may take is cooling, and the soonest cooldown ends within
 *   `retry.maxDelayMs` (0 turns that ceiling off, as for every retry wait);
 * - `blocked`: the soonest cooldown ends past that bound: the run ends with
 *   {@link ModelRouter.stopFor}'s retryable `model_cooldown` stop, which names that route and its end,
 *   and sends nothing;
 * - `none`: no candidate can serve and none is cooling: each was passed over for its key (`keyless` lists
 *   those, in the candidates' order) or by the effort cap or the host's own tests. A run then serves on a candidate
 *   passed over for its key alone (the requested model when it is one), whose own key resolution fails the request,
 *   so the retry rule decides as for any request without a key; with none, it sends nothing;
 * - `aborted`: the run's signal fired.
 * A candidate over the effort cap, the requested model included, neither serves nor counts for the wait. Routes
 * compare as strings, `@upstream` included.
 *
 * From LiteLLM's Router (https://docs.litellm.ai/docs/routing) it takes a cooldown per deployment (here
 * per route, `cooldown_time`), ordered fallbacks (the chain, a content-policy refusal included) and the
 * return to the first deployment once its cooldown ends: the next run's choice starts from the
 * requested model again. Not its `allowed_fails`: the retry policy has already retried the same model
 * by its own rules before it records a failure, so the failure it records cools the
 * route. Nor a wait without a bound: a run waits only as long as `retry.maxDelayMs` lets any retry wait.
 */
import type { AgentRouteStop, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { calculateRateLimitBackoffMs, type Model, parseRateLimitReason, type RateLimitReason } from "@oh-my-pi/pi-ai";
import { MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelStringWithRouting } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { effortCeilingFor, modelSupportsEffortCeiling, type ThinkingLevelCeiling } from "../thinking/levels";
import { cfgRetry } from "./settings";

/** The cooldown of a failure that states no time and whose text names no known limit, and of a refusal: 5 minutes. */
export const DEFAULT_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

/** Why a route cools. */
export type RouteFailureCause = "error" | "usage" | "extension" | "refusal";

const LIMIT_KINDS: Record<RateLimitReason, string> = {
	QUOTA_EXHAUSTED: "usage limit",
	INSUFFICIENT_G1_CREDITS_BALANCE: "usage limit",
	RATE_LIMIT_EXCEEDED: "rate limit",
	CONCURRENT_LIMIT: "too many requests at once",
	MODEL_CAPACITY_EXHAUSTED: "overloaded",
	SERVER_ERROR: "server error",
	UNKNOWN: "failed request",
};
const FAILURE_KINDS: Record<Exclude<RouteFailureCause, "error">, string> = {
	usage: "usage limit",
	extension: "reported by an extension",
	refusal: "content refused",
};
const COOLING_CAUSES: ReadonlySet<string> = new Set([...Object.values(LIMIT_KINDS), ...Object.values(FAILURE_KINDS)]);
const RATE_LIMIT_KINDS: ReadonlySet<string | undefined> = new Set([
	LIMIT_KINDS.RATE_LIMIT_EXCEEDED,
	LIMIT_KINDS.CONCURRENT_LIMIT,
]);

/** The kind of failure a cooldown's record names. The provider's text stays with the session whose request failed. */
function coolingCause({ cause, errorMessage = "", rateLimited }: RouteFailure): string {
	if (cause !== "error") return FAILURE_KINDS[cause];
	const kind = LIMIT_KINDS[parseRateLimitReason(errorMessage)];
	return rateLimited && !RATE_LIMIT_KINDS.has(kind) ? LIMIT_KINDS.RATE_LIMIT_EXCEEDED : kind;
}

/** `cause` when it names a kind of failure: a transcript of an older build can hold the provider's text instead. */
export function knownCoolingCause(cause: string | undefined): string | undefined {
	return cause !== undefined && COOLING_CAUSES.has(cause) ? cause : undefined;
}

/** A failure {@link ModelRouter.recordFailure} records. */
export interface RouteFailure {
	cause: RouteFailureCause;
	/**
	 * When the cooldown ends (epoch ms); else `retryAfterMs` from now; else, for a `refusal` (its text judges the
	 * content and names no limit), {@link DEFAULT_FAILURE_COOLDOWN_MS}; else the backoff `errorMessage` reads as.
	 */
	untilMs?: number;
	retryAfterMs?: number;
	/** `retryAfterMs` is the caller's guess, not a time the provider gave. */
	estimated?: boolean;
	errorMessage?: string;
	/** The provider answered with a rate limit (HTTP 429, no usage limit), whatever its text reads as. */
	rateLimited?: boolean;
	/** Only walks read a cooldown whose end the provider stated: see the module's doc comment. */
	walkOnly?: true;
}

/** A model a run may go to, the spelling (a chain entry) that named it, and the effort that spelling names. */
export interface RouteCandidate {
	model: Model;
	spelling?: string;
	/** The chain key `spelling` is listed under. */
	role?: string;
	thinkingLevel?: ThinkingLevel;
	/** The spelling names `:auto`: the route runs at the level auto thinking starts that model on. */
	autoThinking?: boolean;
	/** The requested model itself: a host's test may hold it apart (the session's context-fit test lets it pass). */
	requested?: boolean;
	/**
	 * The asker serves on a fallback of this, its requested model, so taking it is a return to it: a walk-only
	 * cooldown holds a return as it holds a walk.
	 */
	returning?: true;
}

/** A running cooldown: its route, its end (epoch ms) and its cause. */
export interface CoolingRoute {
	route: string;
	untilMs: number;
	cause: string | undefined;
	/** No provider stated the end ({@link ModelRouter.recordFailure}). */
	estimated?: true;
}

/** A candidate the effort cap passed over before the one that serves: its route and the reason naming the cap. */
export interface CappedRoute {
	route: string;
	reason: string;
}

export type RouteAnswer<T extends RouteCandidate> =
	/**
	 * `passedOver`: why the first candidate passed over did not serve (no credential, spent usage, a cooldown, the
	 * effort cap). `capped`: each candidate the effort cap passed over before `candidate`, in order, that first one
	 * included when the cap passed it over.
	 */
	| { kind: "model"; candidate: T; apiKey: string | undefined; passedOver?: string; capped?: readonly CappedRoute[] }
	| { kind: "wait"; cooling: CoolingRoute }
	| { kind: "blocked"; cooling: CoolingRoute }
	/** `passedOver` and `capped`, with `keyless` only: as a model answer's, for the keyless candidate a host serves. */
	| { kind: "none"; keyless?: readonly T[]; passedOver?: string; capped?: readonly CappedRoute[] }
	| { kind: "aborted" };

/** What a run asks the router: see the module's doc comment. */
export interface RouteRequest<T extends RouteCandidate> {
	/** The candidates, in order. */
	candidates: Iterable<T>;
	/** The run's abort signal: it ends every key read. */
	signal?: AbortSignal;
	/** The session's effort cap on each model: a candidate with no effort at or under its cap is passed over. */
	ceiling?: ThinkingLevelCeiling;
	/** Passes over a candidate before anything else is read: it neither serves nor counts for the wait. */
	excludes?(candidate: T): boolean;
	/**
	 * Whether a rate limit that cools `candidate` ends the choice there, so no candidate after it is walked to: the
	 * session stands on this route with a context it takes to no other model for a rate limit
	 * (`retry.rateLimitFallbackMaxContextTokens`). Read only for a candidate that cools for one, whichever session's
	 * request met it.
	 */
	staysOnRateLimit?(candidate: T): boolean;
	/**
	 * The host's own test of a candidate that is not cooling, before its key is read: `false` passes it over,
	 * `"spent"` passes it over as a candidate whose usage is spent, `"reserve"` keeps it for when no candidate after it
	 * can serve (a coding plan at its usage reserve).
	 */
	admits?(
		candidate: T,
		signal: AbortSignal | undefined,
	): boolean | "reserve" | "spent" | Promise<boolean | "reserve" | "spent">;
	/** `false` reads no key: the answer then only says which candidate is open. */
	key?: false;
	/**
	 * Rethrow unexpected key-read failures during an actual failure walk; availability probes pass them over. Past a
	 * candidate `admits` passes over as spent, the walk takes what the check before that model's call would pick
	 * from it, which passes a failed key read over too.
	 */
	throwOnKeyError?: boolean;
}

/** A recorded cooldown, as {@link ModelRouter} hands it to its `onRecord` listener. */
export interface RecordedCooldown {
	route: string;
	untilMs: number;
	/** The kind of failure ({@link coolingCause}). */
	cause?: string;
	/** Only walks read it ({@link RouteFailure.walkOnly}). */
	walkOnly?: true;
	/** No provider stated its end. */
	estimated?: true;
}

/** A cooldown the session's router recorded, kept in its transcript so a resume in a new process keeps it. */
export const MODEL_COOLDOWN_ENTRY_TYPE = "model-cooldown";

export interface ModelCooldownEntryData {
	/** The cooling route (`provider/id` with its `@upstream`), if present. */
	route?: string;
	untilMs: number;
	/** The kind of failure ({@link coolingCause}). */
	cause?: string;
	/** Only walks read the route's cooldown ({@link RouteFailure.walkOnly}); absent for one that holds every request. */
	walkOnly?: true;
	/** No provider stated the cooldown's end. */
	estimated?: true;
}

/**
 * The candidate a `none` answer of the router serves (no candidate can serve and none is cooling): a model of
 * `requested` the router passed over for its key alone, else the first candidate it passed over for its key alone,
 * in the candidates' order; its own key resolution then fails the request, as any request without a key does.
 * Undefined when the router passed over every candidate for the effort cap or the host's own tests: none of those is
 * permission to send.
 */
export function keylessServing<T extends RouteCandidate>(
	keyless: readonly T[] | undefined,
	requested: readonly Model[],
): T | undefined {
	if (!keyless?.length) return undefined;
	const routes = new Set(requested.map(model => formatModelStringWithRouting(model)));
	return keyless.find(candidate => routes.has(formatModelStringWithRouting(candidate.model))) ?? keyless[0];
}

/** Why a choice passes over a cooling route: it names the route and the failure that cools it. */
function describeCooling({ route, cause }: CoolingRoute): string {
	return cause ? `${route} cools (${cause})` : `${route} cools`;
}

/** The text a run that cannot wait for `cooling` ends with: it names that cooldown and its end. */
export function describeCooldown(cooling: CoolingRoute, boundMs: number): string {
	const cause = cooling.cause ? ` (${cooling.cause})` : "";
	return `Every model this turn can use is cooling; the soonest, ${cooling.route}${cause}, cools until ${new Date(cooling.untilMs).toISOString()}, past retry.maxDelayMs (${boundMs}ms), so the turn ends without a request.`;
}

/**
 * The stop of a turn no route may serve and none cooling ({@link AgentRouteStop} `no_route`): not retryable, naming
 * `requested`, the model the turn asked for. The run's route hook ends a run with it when every candidate is above
 * the effort cap or held back by the turn's own tests, and when the usage check before the run refused it under the
 * `fail-closed` reserve policy; `reason` says which.
 */
export function noRouteStop(requested: Model, reason: string): AgentRouteStop {
	return { code: "no_route", reason, retryable: false, route: formatModelStringWithRouting(requested) };
}

/** Waits for `promise` or an abort; key-read failures read as unavailable unless the failure walk must surface them. */
async function abortable<V>(
	promise: Promise<V>,
	signal: AbortSignal | undefined,
	throwOnError = false,
): Promise<V | undefined> {
	const settled = promise.catch(error => {
		if (throwOnError && !signal?.aborted) throw error;
		return undefined;
	});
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
const NONE = { kind: "none" } as const;

export class ModelRouter {
	readonly #registry: ModelRegistry;
	readonly #settings: Settings;
	readonly #sessionId: () => string | undefined;
	readonly #onRecord: ((cooldown: RecordedCooldown) => void) | undefined;

	constructor(deps: {
		registry: ModelRegistry;
		settings: Settings;
		/** The session id keys resolve for (session-sticky accounts). */
		sessionId?: () => string | undefined;
		/** Hears each cooldown {@link recordFailure} records (the session writes it to its transcript). */
		onRecord?: (cooldown: RecordedCooldown) => void;
	}) {
		this.#registry = deps.registry;
		this.#settings = deps.settings;
		this.#sessionId = deps.sessionId ?? (() => undefined);
		this.#onRecord = deps.onRecord;
	}

	/**
	 * Cools `route` (a model, or the spelling that named it) after a failure and returns the cooldown's
	 * end: `failure.untilMs`, else `retryAfterMs` from now, else 5 minutes for a refusal, else the backoff
	 * the error text reads as (5 minutes for a text that names no known limit), and never before a
	 * deadline the route has already. An end neither the caller nor the provider stated is `estimated`, a usage limit's
	 * too: it steers a session to another model and holds none that has no other ({@link choose}). A
	 * `walkOnly` failure with a stated end records a cooldown only walks read; one that holds
	 * every request, which the route has already, stands over it. The `onRecord` listener hears the cooldown that
	 * holds the route, the one the registry keeps (`ModelRegistry.suppressSelector`), an earlier record's when
	 * that one stands (another session's, another thread's, a provider's longer hint): the transcript of the
	 * session that records keeps the route cooling as long, resumed alone in a new process too.
	 */
	recordFailure(route: Model | string, failure: RouteFailure): number {
		const key = typeof route === "string" ? route : formatModelStringWithRouting(route);
		const untilMs = failure.untilMs ?? Date.now() + this.#cooldownMs(failure);
		const stated = failure.untilMs !== undefined || ((failure.retryAfterMs ?? 0) > 0 && !failure.estimated);
		const kept = this.#registry.suppressSelector(key, untilMs, {
			cause: coolingCause(failure),
			...(stated ? failure.walkOnly && { walkOnly: true } : { estimated: true }),
		});
		this.#onRecord?.({ route: key, ...kept });
		return kept.untilMs;
	}

	#cooldownMs(failure: RouteFailure): number {
		if (failure.retryAfterMs !== undefined && failure.retryAfterMs > 0) return failure.retryAfterMs;
		if (failure.cause === "refusal") return DEFAULT_FAILURE_COOLDOWN_MS;
		const reason = parseRateLimitReason(failure.errorMessage ?? "");
		return reason === "UNKNOWN" ? DEFAULT_FAILURE_COOLDOWN_MS : calculateRateLimitBackoffMs(reason);
	}

	/**
	 * The running cooldown of `model` (and of `spelling`, a chain entry that names it) that holds every request to
	 * it: the later of the registry's deadline for either key. With `walk`, a walk-only record of either key
	 * counts too: what a choice reads for a candidate it walks to ({@link cooldownOf}). Undefined while none runs.
	 */
	cooldown(model: Model, spelling?: string, walk = false): CoolingRoute | undefined {
		const route = formatModelStringWithRouting(model);
		let cooling: CoolingRoute | undefined;
		for (const key of spelling !== undefined && spelling !== route ? [route, spelling] : [route]) {
			const suppression = this.#registry.selectorSuppression(key);
			if (!suppression || (suppression.walkOnly && !walk)) continue;
			if (!cooling || suppression.untilMs > cooling.untilMs) {
				const { untilMs, cause, estimated } = suppression;
				cooling = { route, untilMs, cause, estimated };
			}
		}
		return cooling;
	}

	/**
	 * The running cooldown that passes `candidate` over in a choice: {@link cooldown} of its model and spelling,
	 * a walk-only record included unless the candidate is the asker's requested model and the asker does not
	 * serve on a fallback of it (`requested` without `returning`).
	 */
	cooldownOf(candidate: RouteCandidate): CoolingRoute | undefined {
		const own = candidate.requested === true && candidate.returning !== true;
		return this.cooldown(candidate.model, candidate.spelling, !own);
	}

	/** When the cooldown of `model` that holds every request to it ends (epoch ms), or undefined while none runs. */
	cooldownUntil(model: Model, spelling?: string): number | undefined {
		return this.cooldown(model, spelling)?.untilMs;
	}

	/** How long a run may wait for a cooling model: `retry.maxDelayMs`, or no bound when it is 0. */
	waitBoundMs(): number {
		const maxDelayMs = cfgRetry.get(this.#settings).maxDelayMs;
		return maxDelayMs > 0 ? maxDelayMs : Number.POSITIVE_INFINITY;
	}

	/**
	 * Whether `candidate` may serve at all, before its cooldown is read: the host's exclusion and the effort cap. The
	 * cap holds for the requested model too: one with an effort at or under it runs at its effort clamped to the cap,
	 * one whose lowest effort is above it is passed over like any other candidate.
	 */
	#eligible<T extends RouteCandidate>(request: RouteRequest<T>, candidate: T): boolean {
		return !request.excludes?.(candidate) && this.#overEffortCap(request, candidate) === undefined;
	}

	/**
	 * Why the effort cap passes `candidate` over, naming the cap and the model; undefined when it has an effort at or
	 * under the cap, or no cap holds. A route change past it records the reason as its cause (`effort-cap`).
	 */
	#overEffortCap<T extends RouteCandidate>(request: RouteRequest<T>, candidate: T): string | undefined {
		const ceiling = effortCeilingFor(request.ceiling, candidate.model);
		if (ceiling === undefined || modelSupportsEffortCeiling(candidate.model, ceiling)) return undefined;
		return `effort cap ${ceiling}: ${formatModelStringWithRouting(candidate.model)} has no effort at or under it`;
	}

	/**
	 * The one candidate a choice found cooling, when that does not hold it: the requested model, once no other
	 * candidate can serve or is worth waiting for, or the route a rate limit ended the choice on (`stayed`), and a
	 * cooldown whose end is a guess. The failure can be another session's. A return is no exception: a fallback that
	 * could still serve would have been the answer.
	 */
	#unheld<T extends RouteCandidate>(cooling: readonly T[], stayed: boolean): T | undefined {
		const [sole] = cooling;
		if (cooling.length !== 1 || !(sole?.requested || stayed)) return undefined;
		return this.cooldownOf(sole!)?.estimated ? sole : undefined;
	}

	/** Whether the choice ends at `candidate`, which `cooling` holds: see {@link RouteRequest.staysOnRateLimit}. */
	#staysAt<T extends RouteCandidate>(request: RouteRequest<T>, candidate: T, cooling: CoolingRoute): boolean {
		return RATE_LIMIT_KINDS.has(cooling.cause) && request.staysOnRateLimit?.(candidate) === true;
	}

	/** The wait or block for `soonest`, by the wait bound; `none` without one, naming the `keyless` candidates. */
	#waitOrBlock<T extends RouteCandidate>(soonest: CoolingRoute | undefined, keyless?: readonly T[]): RouteAnswer<T> {
		if (!soonest) return keyless?.length ? { kind: "none", keyless } : NONE;
		const waitMs = soonest.untilMs - Date.now();
		return { kind: waitMs > this.waitBoundMs() ? "blocked" : "wait", cooling: soonest };
	}

	/** The one answer for `request`: see the module's doc comment. */
	async choose<T extends RouteCandidate>(request: RouteRequest<T>): Promise<RouteAnswer<T>> {
		const { signal } = request;
		let soonest: CoolingRoute | undefined;
		// Why the first candidate passed over did not serve: a route change names it as its reason.
		let passedOver: string | undefined;
		const passOver = (reason: string): void => {
			passedOver ??= reason;
		};
		// Each candidate the effort cap passed over, once per route: a route change records each one.
		const capped: CappedRoute[] = [];
		const cappedSoFar = (): readonly CappedRoute[] | undefined => (capped.length > 0 ? capped : undefined);
		const cooled: T[] = [];
		let stayed = false;
		const cooling = (candidate: T): boolean => {
			const found = this.cooldownOf(candidate);
			if (!found) return false;
			cooled.push(candidate);
			if (!soonest || found.untilMs < soonest.untilMs) soonest = found;
			passOver(describeCooling(found));
			stayed ||= this.#staysAt(request, candidate, found);
			return true;
		};
		// The candidates passed over for their key alone (`none` names them).
		const keyless: T[] = [];
		// Whether a key read that fails surfaces: only until the walk passes over a spent candidate.
		let throwOnKeyError = request.throwOnKeyError === true;
		// The candidate's key, read under the run's signal: its answer, `undefined` to pass it over, or aborted.
		const serve = async (candidate: T, unheld = false): Promise<RouteAnswer<T> | undefined> => {
			if (request.key === false) {
				// The host's test may have awaited: a cooldown recorded meanwhile passes the candidate over.
				if (!unheld && cooling(candidate)) return undefined;
				return { kind: "model", candidate, apiKey: undefined, passedOver, capped: cappedSoFar() };
			}
			// A session restricted to an OAuth account pool throws for a provider none of its pooled accounts can
			// serve: that candidate is unavailable, exactly like one without a credential.
			const apiKey = await abortable(
				(async () => {
					try {
						return await this.#registry.getApiKey(candidate.model, this.#sessionId(), {
							signal,
						});
					} catch (error) {
						if (error instanceof MissingApiKeyError) return undefined;
						throw error;
					}
				})(),
				signal,
				throwOnKeyError,
			);
			if (signal?.aborted) return ABORTED;
			// A cooldown recorded while the key was read (a sibling's failure) passes the candidate over.
			if (!unheld && cooling(candidate)) return undefined;
			if (!apiKey) {
				passOver(`no credential for ${candidate.model.provider}`);
				keyless.push(candidate);
				return undefined;
			}
			return { kind: "model", candidate, apiKey, passedOver, capped: cappedSoFar() };
		};
		// Candidates at their usage reserve: they serve only when no candidate past them can.
		const reserved: T[] = [];
		for (const candidate of request.candidates) {
			if (stayed) break;
			if (signal?.aborted) return ABORTED;
			if (request.excludes?.(candidate)) continue;
			const overCap = this.#overEffortCap(request, candidate);
			if (overCap) {
				passOver(overCap);
				const route = formatModelStringWithRouting(candidate.model);
				if (!capped.some(entry => entry.route === route)) capped.push({ route, reason: overCap });
				continue;
			}
			if (cooling(candidate)) continue;
			const admitted = request.admits ? await request.admits(candidate, signal) : true;
			if (signal?.aborted) return ABORTED;
			if (admitted === false || admitted === "spent") {
				passOver(`usage spent for ${formatModelStringWithRouting(candidate.model)}`);
				if (admitted === "spent") throwOnKeyError = false;
				continue;
			}
			if (admitted === "reserve") {
				passOver(`usage at the reserve for ${formatModelStringWithRouting(candidate.model)}`);
				reserved.push(candidate);
				continue;
			}
			const answer = await serve(candidate);
			if (answer) return answer;
		}
		for (const candidate of reserved) {
			if (stayed) break;
			const answer = await serve(candidate);
			if (answer) return answer;
		}
		const unheld = this.#unheld(cooled, stayed);
		if (unheld) {
			const answer = await serve(unheld, true);
			if (answer) return answer;
			soonest = undefined;
		}
		const answer = this.#waitOrBlock(soonest, keyless);
		return answer.kind === "none" && answer.keyless ? { ...answer, passedOver, capped: cappedSoFar() } : answer;
	}

	/**
	 * {@link choose} without a key read or the host's own usage test, answered at once: the first eligible
	 * candidate that is not cooling, else the wait or block for the soonest
	 * cooldown. The session reads it when its requested model changes between runs, so it shows the route its next run
	 * will most likely serve on; that run's hook makes the full choice.
	 */
	chooseNow<T extends RouteCandidate>(request: Omit<RouteRequest<T>, "admits" | "key" | "signal">): RouteAnswer<T> {
		let soonest: CoolingRoute | undefined;
		let passedOver: string | undefined;
		const cooled: T[] = [];
		let stayed = false;
		for (const candidate of request.candidates) {
			if (request.excludes?.(candidate)) continue;
			const overCap = this.#overEffortCap(request, candidate);
			const found = overCap ? undefined : this.cooldownOf(candidate);
			if (!overCap && !found) return { kind: "model", candidate, apiKey: undefined, passedOver };
			passedOver ??= overCap ?? describeCooling(found!);
			if (!found) continue;
			cooled.push(candidate);
			if (!soonest || found.untilMs < soonest.untilMs) soonest = found;
			stayed = this.#staysAt(request, candidate, found);
			if (stayed) break;
		}
		const unheld = this.#unheld(cooled, stayed);
		return unheld ? { kind: "model", candidate: unheld, apiKey: undefined } : this.#waitOrBlock(soonest);
	}

	/**
	 * The candidate a choice over `request` serves whatever a key read would find, known at once: the only eligible
	 * candidate, when it is not cooling. With a key, {@link choose} answers it; without one, its `none` answer names
	 * it alone, and {@link keylessServing} serves it. Undefined when another candidate is eligible, the only one cools
	 * or none is eligible: the choice then needs {@link choose}.
	 */
	soleServing<T extends RouteCandidate>(request: Omit<RouteRequest<T>, "admits" | "key" | "signal">): T | undefined {
		let sole: T | undefined;
		for (const candidate of request.candidates) {
			if (!this.#eligible(request, candidate)) continue;
			if (sole) return undefined;
			sole = candidate;
		}
		return sole && this.cooldownOf(sole) === undefined ? sole : undefined;
	}

	/** The stop a run ends with when every route it may take is cooling past the wait bound (`blocked`). */
	stopFor(cooling: CoolingRoute): AgentRouteStop {
		return {
			code: "model_cooldown",
			reason: describeCooldown(cooling, this.waitBoundMs()),
			retryable: true,
			route: cooling.route,
			retryAtMs: cooling.untilMs,
		};
	}
}
