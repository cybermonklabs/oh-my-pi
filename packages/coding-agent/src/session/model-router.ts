/**
 * The model router: the one choice of the route that serves a run, and the one record of a failed route.
 *
 * A session holds two models. The requested model is the one a person, an extension, prewalk, a plan
 * handoff, startup or a resume chose; only those write it. The serving route is the one a run's
 * requests go to; only this router's answer writes it: the agent's route hook, asked once per run
 * before the run's first request (`Agent.setRouteHook`), and the session's re-route after its
 * requested model changes while no run is going (`AgentSession`, {@link ModelRouter.chooseNow}). A
 * route stays fixed for its run: a switch inside a run would change the provider state, the prompt
 * cache key, the tools and the system prompt under it. The side requests of a session
 * (`#sideStreamFn`) ask the same {@link ModelRouter.choose} for their own route.
 *
 * What it records. {@link ModelRouter.recordFailure} cools a route after a failure, at the one record
 * site of a session (its error handler, `turn-recovery.ts`) and for an extension
 * (`ctx.models.recordFailure`): the route is the model's `provider/id` with its `@upstream` route
 * (`formatModelStringWithRouting`), and the record keeps the cause and the deadline. Of two deadlines
 * of one route the later stands, in this thread and at the thread that owns the record
 * (`ModelRegistry.suppressSelector`), so no record shortens a cooldown another session or a provider's
 * longer hint set. A cooldown ends at its deadline and only then: no prompt, message,
 * daemon prompt, compaction, person's choice or other input ends one.
 *
 * What a record holds follows what the failure says. A failure of the endpoint alone (`cause: "error"`: a
 * provider error, a timed rate limit) cools the serving route it came from, the API included
 * (`servingRouteKey`), because the same model on another API is another route with its own endpoint, which a
 * resolver may serve the next request on. A failure the rows share — a usage limit or an account-policy denial
 * of the account (`modelWide`), a credential failure, a content refusal of the model — cools the name, so every
 * row of it waits. Every reader that decides where a request goes reads the record against the route the request
 * would leave from: the send guard (`model-cooldown-guard.ts`) against the model it is handed, a choice against
 * each candidate's own route ({@link ModelRouter.cooldownOf}).
 *
 * One record is walk-only (`RouteFailure.walkOnly`): a usage limit of a model that has no other candidate.
 * Nothing walks from that failure, and the account is the credential store's to hold until its reset, a saved
 * reset or a top-up, so the record holds no request of the session that asks for that model and serves on it:
 * its next prompt, and its resume, go to the model. Every other choice reads the record as a cooldown
 * ({@link ModelRouter.cooldownOf}): a walk passes the model over as a fallback of another model, and a session
 * or advisor that serves on a fallback of it does not go back to it before the record ends. A cooldown that
 * holds every request stands over a walk-only one of the same route.
 *
 * What it answers. {@link ModelRouter.choose} takes the candidates in their order (the requested
 * model, then its chain) and answers the first that a host's test does not pass over (`excludes`),
 * whose effort fits the cap, that is not cooling, passes the host's own test (`admits`) and has a key,
 * read under the run's abort signal; a cooldown recorded while the key was read passes it over too:
 * - `model`: the candidate the run goes to, with its key;
 * - `wait`: every candidate the run may take is cooling, and the soonest cooldown ends within
 *   `retry.maxDelayMs` (0 turns that ceiling off, as for every retry wait);
 * - `blocked`: the soonest cooldown ends past `retry.maxDelayMs`: the run ends with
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
 * by its own rules before it records a failure (`sami`'s rule), so the failure it records cools the
 * route. Nor a wait without a bound: a run waits only as long as `retry.maxDelayMs` lets any retry wait.
 */
import type { AgentRouteStop, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import { calculateRateLimitBackoffMs, parseRateLimitReason } from "@oh-my-pi/pi-ai";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import { type ModelRegistry, probeModelApiKey, type SelectorCooldownRecord } from "../config/model-registry";
import { formatModelStringWithRouting, servingRouteKey } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { cfgRetry } from "./settings";

/** The cooldown of a failure that states no time and whose text names no known limit, and of a refusal: 5 minutes. */
export const DEFAULT_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

/** Why a route cools. */
export type RouteFailureCause = "error" | "usage" | "credential" | "extension" | "refusal";

/** A failure {@link ModelRouter.recordFailure} records. */
export interface RouteFailure {
	cause: RouteFailureCause;
	/**
	 * When the cooldown ends (epoch ms); else `retryAfterMs` from now; else, for a `refusal` (its text judges the
	 * content and names no limit), {@link DEFAULT_FAILURE_COOLDOWN_MS}; else the backoff `errorMessage` reads as.
	 */
	untilMs?: number;
	retryAfterMs?: number;
	errorMessage?: string;
	/** Only walks read the cooldown: see the module's doc comment. */
	walkOnly?: true;
	/**
	 * The failure holds for every row of the model's name, not only the route it came from: a usage limit or an
	 * account-policy denial the rows share an account for, a content refusal the model makes of the request. The
	 * record then cools the name; without it an `error` cools the serving route alone
	 * ({@link ModelRouter.recordFailure}).
	 */
	modelWide?: true;
}

/** A model a run may go to, the spelling (a chain entry) that named it, and the effort that spelling names. */
export interface RouteCandidate {
	model: Model;
	spelling?: string;
	thinkingLevel?: ThinkingLevel;
	/** The spelling names `:auto`: the route runs at the level auto thinking starts that model on. */
	autoThinking?: boolean;
	/** The requested model itself: a host's test may hold it apart (the session's context-fit test asks it first). */
	requested?: boolean;
	/**
	 * The asker serves on a fallback of this, its requested model, so taking it is a return to it: a walk-only
	 * cooldown holds a return as it holds a walk.
	 */
	returning?: true;
	/**
	 * The route a run of this candidate would send to: the model the agent adopts for it (`Agent.resolveModel`),
	 * which a resolver may put on another API than its catalog row names. A cooldown that holds one route of a
	 * name holds this candidate only when it is the route the request would leave from, so a choice reads it here
	 * ({@link ModelRouter.cooldownOf}). Absent when the row is the route.
	 */
	serving?: Model;
}

/** A running cooldown: its route, its end (epoch ms) and its cause. */
export interface CoolingRoute {
	route: string;
	untilMs: number;
	cause: string | undefined;
}

export type RouteAnswer<T extends RouteCandidate> =
	/** `passedOver`: why the first candidate passed over did not serve (no credential, spent usage, a cooldown). */
	| { kind: "model"; candidate: T; apiKey: string | undefined; passedOver?: string }
	| { kind: "wait"; cooling: CoolingRoute }
	| { kind: "blocked"; cooling: CoolingRoute }
	| { kind: "none"; keyless?: readonly T[]; passedOver?: string }
	| { kind: "aborted" };

/** What a run asks the router: see the module's doc comment. */
export interface RouteRequest<T extends RouteCandidate> {
	/** The candidates, in order. */
	candidates: Iterable<T>;
	/** The run's abort signal: it ends every key read. */
	signal?: AbortSignal;
	/** The session's effort cap: a candidate with no effort at or under it is passed over. */
	ceiling?: Effort;
	/** Passes over a candidate before anything else is read: it neither serves nor counts for the wait. */
	excludes?(candidate: T): boolean;
	/**
	 * The host's own test of a candidate that is not cooling, before its key is read: `false` passes it over,
	 * `"reserve"` keeps it for when no candidate after it can serve (a coding plan at its usage reserve).
	 */
	admits?(candidate: T, signal: AbortSignal | undefined): boolean | "reserve" | Promise<boolean | "reserve">;
	/** `false` reads no key: the answer then only says which candidate is open. */
	key?: false;
	/** The provider session keys resolve for, when not the session's own (an advisor's). */
	keySessionId?: string;
}

/** A recorded cooldown, as {@link ModelRouter} hands it to its `onRecord` listener. */
export interface RecordedCooldown {
	route: string;
	untilMs: number;
	cause?: string;
	/** Only walks read it ({@link RouteFailure.walkOnly}). */
	walkOnly?: true;
	/**
	 * The serving route the record holds, when it holds that one row of the name alone
	 * ({@link SelectorCooldown.routeKey}): a session writes it to its transcript, so a resume records the same
	 * cooldown rather than one that holds every API of the model.
	 */
	routeKey?: string;
}

/**
 * The candidate a `none` answer of the router serves (no candidate can serve and none is cooling): a model of
 * `requested` the router passed over for its key alone, else the first candidate it passed over for its key alone,
 * in the candidates' order; its own key resolution then fails the request, as any request without a key does. A
 * model of `requested` is its route with its API ({@link servingRouteKey}): the same model on another API is another
 * candidate. Undefined when the router passed over every candidate for the effort cap or the host's own tests: none of
 * those is permission to send.
 */
export function keylessServing<T extends RouteCandidate>(
	keyless: readonly T[] | undefined,
	requested: readonly Model[],
): T | undefined {
	if (!keyless?.length) return undefined;
	const routes = new Set(requested.map(model => servingRouteKey(model)));
	return keyless.find(candidate => routes.has(servingRouteKey(candidate.model))) ?? keyless[0];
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

/** A turn no route could serve ends with this (`code`, `retryable`, the route and its deadline: {@link AgentRouteStop}). */
export class ModelCooldownError extends Error {
	readonly stop: AgentRouteStop;
	constructor(stop: AgentRouteStop) {
		super(stop.reason);
		this.name = "ModelCooldownError";
		this.stop = stop;
	}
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
const NONE = { kind: "none" } as const;

export class ModelRouter {
	readonly #registry: ModelRegistry;
	readonly #settings: Settings;
	readonly #sessionId: () => string | undefined;
	readonly #onRecord: ((cooldown: RecordedCooldown) => void) | undefined;
	readonly #recorded: (() => Iterable<SelectorCooldownRecord>) | undefined;
	readonly #loadMissing: ((error: unknown) => Promise<boolean>) | undefined;

	constructor(deps: {
		registry: ModelRegistry;
		settings: Settings;
		/** The session id keys resolve for (session-sticky accounts). */
		sessionId?: () => string | undefined;
		/** Hears each cooldown {@link recordFailure} records (the session writes it to its transcript). */
		onRecord?: (cooldown: RecordedCooldown) => void;
		/**
		 * The cooldowns the asking session's own transcript records: each choice reads them beside the registry's, so
		 * they hold that session's routes before the registry shares them (a session switch shares the target's only
		 * at its commit).
		 */
		recorded?: () => Iterable<SelectorCooldownRecord>;
		/**
		 * Loads what a host test of a candidate read and the session has not loaded yet (the history before a
		 * compaction's cut): true once it did, so {@link choose} asks again; false leaves the error to the asker.
		 */
		loadMissing?: (error: unknown) => Promise<boolean>;
	}) {
		this.#registry = deps.registry;
		this.#settings = deps.settings;
		this.#sessionId = deps.sessionId ?? (() => undefined);
		this.#onRecord = deps.onRecord;
		this.#recorded = deps.recorded;
		this.#loadMissing = deps.loadMissing;
	}

	/**
	 * Cools `route` (a model, or the spelling that named it) after a failure and returns the cooldown's
	 * end: `failure.untilMs`, else `retryAfterMs` from now, else 5 minutes for a refusal, else the backoff
	 * the error text reads as (5 minutes for a text that names no known limit), and never before a
	 * deadline the route has already. A `walkOnly` failure records a cooldown only walks read; one that holds
	 * every request, which the route has already, stands over it. The `onRecord` listener hears the cooldown that
	 * holds the route, the one the registry keeps (`ModelRegistry.suppressSelector`), an earlier record's when
	 * that one stands (another session's, another thread's, a provider's longer hint): the transcript of the
	 * session that records keeps the route cooling as long, resumed alone in a new process too.
	 *
	 * What the record holds follows what the failure says, not the name it failed under: a failure of the route
	 * alone (a provider error, a timed rate limit) cools that serving route (`servingRouteKey`: the API too), so
	 * the same model on another API, which is another route with its own endpoint, serves on; a `modelWide`
	 * failure (a usage limit, an account-policy denial, a content refusal) cools every row of the name, which
	 * shares the account and the judgement. A spelling names no API, so a failure recorded under one is
	 * model-wide.
	 */
	recordFailure(route: Model | string, failure: RouteFailure): number {
		const key = typeof route === "string" ? route : formatModelStringWithRouting(route);
		const untilMs = failure.untilMs ?? Date.now() + this.#cooldownMs(failure);
		// A cause other than `error` holds for every row of the name whatever the caller says: a usage limit and a
		// credential failure are the account's, a refusal is the model's judgement of the request, and an extension
		// records a model, not an endpoint. A spelling (a string `route`) names no API either.
		const routeKey =
			typeof route === "string" || failure.modelWide === true || failure.cause !== "error"
				? undefined
				: servingRouteKey(route);
		const kept = this.#registry.suppressSelector(
			key,
			untilMs,
			this.#describeCause(failure),
			failure.walkOnly,
			routeKey,
		);
		this.#onRecord?.({ route: key, ...kept });
		return kept.untilMs;
	}

	#cooldownMs(failure: RouteFailure): number {
		if (failure.retryAfterMs !== undefined && failure.retryAfterMs > 0) return failure.retryAfterMs;
		if (failure.cause === "refusal") return DEFAULT_FAILURE_COOLDOWN_MS;
		const reason = parseRateLimitReason(failure.errorMessage ?? "");
		return reason === "UNKNOWN" ? DEFAULT_FAILURE_COOLDOWN_MS : calculateRateLimitBackoffMs(reason);
	}

	#describeCause(failure: RouteFailure): string {
		const text = failure.errorMessage?.trim();
		return text ? `${failure.cause}: ${text.length > 160 ? `${text.slice(0, 157)}...` : text}` : failure.cause;
	}

	/**
	 * The running cooldown of `model` (and of `spelling`, a chain entry that names it) that holds every request to
	 * it: the later of the registry's deadline for any of its keys, or of the asking session's own records
	 * (`recorded`). With `walk`, a walk-only record of a key counts too: what a choice reads for a candidate it walks
	 * to ({@link cooldownOf}). A record of a transient failure holds only the serving route it came from, so each key
	 * is read against the route a request would leave from — `serving` when a resolver moves the model off its own
	 * row, else the model's own route (`servingRouteKey`: the API too) — and holds no request of the same name on
	 * another API. `serving`'s own selector is read too: a resolver may adopt the candidate as another model, whose
	 * record the send guard reads before the request leaves, so a choice that skipped it would select a route that
	 * cannot send. Undefined while none runs.
	 */
	cooldown(model: Model, spelling?: string, walk = false, serving?: Model): CoolingRoute | undefined {
		const route = formatModelStringWithRouting(model);
		const servingKey = servingRouteKey(serving ?? model);
		const recorded = this.#recorded && [...this.#recorded()];
		const keys = new Set([route]);
		if (spelling !== undefined) keys.add(spelling);
		if (serving !== undefined) keys.add(formatModelStringWithRouting(serving));
		let cooling: CoolingRoute | undefined;
		for (const key of keys) {
			const suppression = this.#registry.selectorSuppression(key, servingKey, recorded);
			if (!suppression || (suppression.walkOnly && !walk)) continue;
			if (!cooling || suppression.untilMs > cooling.untilMs) {
				cooling = { route, untilMs: suppression.untilMs, cause: suppression.cause };
			}
		}
		return cooling;
	}

	/**
	 * The running cooldown that passes `candidate` over in a choice: {@link cooldown} of its model and spelling,
	 * read against the route a run of it would send to ({@link RouteCandidate.serving}), a walk-only record
	 * included unless the candidate is the asker's requested model and the asker does not serve on a fallback of
	 * it (`requested` without `returning`).
	 */
	cooldownOf(candidate: RouteCandidate): CoolingRoute | undefined {
		const own = candidate.requested === true && candidate.returning !== true;
		return this.cooldown(candidate.model, candidate.spelling, !own, candidate.serving);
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
		if (request.excludes?.(candidate)) return false;
		return request.ceiling === undefined || modelSupportsEffortCeiling(candidate.model, request.ceiling);
	}

	/**
	 * The wait or block for `soonest`, by the wait bound; `none` without one, naming the `keyless` candidates and why
	 * the first candidate passed over did not serve (`passedOver`).
	 */
	#waitOrBlock<T extends RouteCandidate>(
		soonest: CoolingRoute | undefined,
		keyless?: readonly T[],
		passedOver?: string,
	): RouteAnswer<T> {
		if (!soonest) {
			if (!keyless?.length && passedOver === undefined) return NONE;
			return { kind: "none", ...(keyless?.length ? { keyless } : {}), ...(passedOver ? { passedOver } : {}) };
		}
		return soonest.untilMs - Date.now() <= this.waitBoundMs()
			? { kind: "wait", cooling: soonest }
			: { kind: "blocked", cooling: soonest };
	}

	/**
	 * The one answer for `request`: see the module's doc comment. A host test that reads what the session has not
	 * loaded yet (a fit check of a model that stands before the newest compaction's cut reads the history before it)
	 * waits for the session to load it (`loadMissing`), and the choice starts again; no route is chosen on a test that
	 * could not read.
	 */
	async choose<T extends RouteCandidate>(request: RouteRequest<T>): Promise<RouteAnswer<T>> {
		for (;;) {
			try {
				return await this.#chooseOnce(request);
			} catch (error) {
				if (!(await this.#loadMissing?.(error))) throw error;
			}
		}
	}

	async #chooseOnce<T extends RouteCandidate>(request: RouteRequest<T>): Promise<RouteAnswer<T>> {
		const { signal } = request;
		let soonest: CoolingRoute | undefined;
		// Why the first candidate passed over did not serve: a route change names it as its reason.
		let passedOver: string | undefined;
		const passOver = (reason: string): void => {
			passedOver ??= reason;
		};
		const cooling = (candidate: T): boolean => {
			const found = this.cooldownOf(candidate);
			if (!found) return false;
			if (!soonest || found.untilMs < soonest.untilMs) soonest = found;
			passOver(found.cause ? `${found.route} cools (${found.cause})` : `${found.route} cools`);
			return true;
		};
		// The candidates passed over for their key alone (`none` names them).
		const keyless: T[] = [];
		// The candidate's key, read under the run's signal: its answer, `undefined` to pass it over, or aborted.
		const serve = async (candidate: T): Promise<RouteAnswer<T> | undefined> => {
			if (request.key === false) {
				// The host's test may have awaited: a cooldown recorded meanwhile passes the candidate over.
				if (cooling(candidate)) return undefined;
				return { kind: "model", candidate, apiKey: undefined, passedOver };
			}
			// A key read that rejects or throws (a pooled key lookup refused) passes the candidate over like no key.
			// The credential belongs to the route the request leaves from, not to the catalog name that reached it:
			// a resolver may serve this candidate on another API, under another endpoint or another model's name,
			// whose own key is the one the send will use ({@link RouteCandidate.serving}).
			const serving = candidate.serving ?? candidate.model;
			const apiKey = await abortable(
				(async () =>
					probeModelApiKey(this.#registry, serving, request.keySessionId ?? this.#sessionId(), {
						signal,
					}))(),
				signal,
			);
			if (signal?.aborted) return ABORTED;
			// A cooldown recorded while the key was read (a sibling's failure) passes the candidate over.
			if (cooling(candidate)) return undefined;
			if (!apiKey) {
				passOver(`no credential for ${serving.provider}`);
				keyless.push(candidate);
				return undefined;
			}
			return { kind: "model", candidate, apiKey, passedOver };
		};
		// Candidates at their usage reserve serve only when no candidate past them can (`admits` answers "reserve").
		const reserved: T[] = [];
		for (const candidate of request.candidates) {
			if (signal?.aborted) return ABORTED;
			if (!this.#eligible(request, candidate)) continue;
			if (cooling(candidate)) continue;
			const admitted = request.admits ? await request.admits(candidate, signal) : true;
			if (signal?.aborted) return ABORTED;
			if (admitted === false) {
				passOver(`usage spent for ${formatModelStringWithRouting(candidate.model)}`);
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
			const answer = await serve(candidate);
			if (answer) return answer;
		}
		return this.#waitOrBlock(soonest, keyless, passedOver);
	}

	/**
	 * {@link choose} without a key read or the host's own test, answered at once: the first eligible
	 * candidate that is not cooling, else the wait or block for the soonest cooldown. The session reads
	 * it when its requested model changes between runs, so it shows the route its next run will most
	 * likely serve on; that run's hook makes the full choice.
	 */
	chooseNow<T extends RouteCandidate>(request: Omit<RouteRequest<T>, "admits" | "key" | "signal">): RouteAnswer<T> {
		let soonest: CoolingRoute | undefined;
		for (const candidate of request.candidates) {
			if (!this.#eligible(request, candidate)) continue;
			const found = this.cooldownOf(candidate);
			if (!found) return { kind: "model", candidate, apiKey: undefined };
			if (!soonest || found.untilMs < soonest.untilMs) soonest = found;
		}
		return this.#waitOrBlock(soonest);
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
