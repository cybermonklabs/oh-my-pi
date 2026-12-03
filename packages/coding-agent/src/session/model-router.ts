/**
 * The model router: the one choice of the route that serves a run.
 *
 * A session holds two models. The requested model is the one a person, an extension, startup or a
 * resume chose; only those write it. The serving route is the one a run's requests go to; only the
 * agent's route hook writes it (`Agent.setRouteHook`, asked once per run before the run's first
 * request), with this router's answer. A route stays fixed for its run: a switch inside a run would
 * change the provider state, the prompt cache key, the tools and the system prompt under it.
 *
 * What it reads. A route cools until a deadline: the registry's cooldown for the route or the chain
 * entry that names it (`ModelRegistry.suppressSelector`), and the session tree's `cyber_policy` hold,
 * which cools every OpenAI route, and every route whose family the catalog cannot tell, for
 * `retry.cyberPolicyCooldownMs` (`cyber-policy-closure.ts`). A cooldown ends at its deadline and only
 * then.
 *
 * What it answers. {@link ModelRouter.choose} takes the candidates in their order (the requested model,
 * then its fallback chain) and answers the first that is not cooling, honours the effort cap, and has a
 * key, read under the run's abort signal:
 * - `model`: the candidate the run goes to, with its key;
 * - `wait`: every candidate is cooling, and the soonest cooldown ends within `retry.maxDelayMs` (0 turns
 *   that ceiling off, as for every retry wait);
 * - `blocked`: the soonest cooldown ends past `retry.maxDelayMs`: the run ends with
 *   {@link describeCooldown}'s text and sends nothing;
 * - `none`: no candidate can serve and none is cooling;
 * - `aborted`: the run's signal fired.
 *
 * From LiteLLM's Router (https://docs.litellm.ai/docs/routing) it takes a cooldown per deployment (here
 * per route), ordered fallbacks (the chain, a content-policy refusal included) and the return to the
 * first deployment once its cooldown ends: the next run's choice starts from the requested model again.
 */
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import { type ModelRegistry, probeModelApiKey } from "../config/model-registry";
import { formatModelStringWithRouting } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { CyberPolicyClosureApi } from "./cyber-policy-closure";
import { cfgRetry, cfgRetryCyberPolicyCooldownMs } from "./settings";

/** A model a run may go to, the spelling (a chain entry) that named it, and the effort that spelling names. */
export interface RouteCandidate {
	model: Model;
	spelling?: string;
	thinkingLevel?: ThinkingLevel;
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
	| { kind: "aborted" };

/** What a run asks the router: see the module's doc comment. */
export interface RouteRequest<T extends RouteCandidate> {
	/** The candidates, in order. */
	candidates: Iterable<T>;
	/** The run's abort signal: it ends every key read. */
	signal?: AbortSignal;
	/** The session's effort cap: a candidate with no effort at or under it is passed over. */
	ceiling?: Effort;
	/** `false` reads no key: the answer then only says which candidate is open. */
	key?: false;
}

/** The text a run that cannot wait for `cooling` ends with: it names that cooldown and its end. */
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
	 * The running cooldown of `model` (and of `spelling`, a chain entry that names it): the later of the
	 * registry's deadline for either key and, while the cyber_policy hold closes `model`, the hold's end.
	 * Undefined while none runs.
	 */
	cooldown(model: Model, spelling?: string): CoolingRoute | undefined {
		const route = formatModelStringWithRouting(model);
		let cooling: CoolingRoute | undefined;
		for (const key of spelling !== undefined && spelling !== route ? [route, spelling] : [route]) {
			const untilMs = this.#registry.selectorSuppressedUntil(key);
			if (untilMs !== undefined && (!cooling || untilMs > cooling.untilMs)) {
				cooling = { route, untilMs, cause: undefined };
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

	/** How long a run may wait for a cooling model: `retry.maxDelayMs`, or no bound when it is 0. */
	waitBoundMs(): number {
		const maxDelayMs = cfgRetry.get(this.#settings).maxDelayMs;
		return maxDelayMs > 0 ? maxDelayMs : Number.POSITIVE_INFINITY;
	}

	/** The one answer for `request`: see the module's doc comment. */
	async choose<T extends RouteCandidate>(request: RouteRequest<T>): Promise<RouteAnswer<T>> {
		const { signal } = request;
		let soonest: CoolingRoute | undefined;
		for (const candidate of request.candidates) {
			if (signal?.aborted) return ABORTED;
			const cooling = this.cooldown(candidate.model, candidate.spelling);
			if (cooling) {
				if (!soonest || cooling.untilMs < soonest.untilMs) soonest = cooling;
				continue;
			}
			if (request.ceiling !== undefined && !modelSupportsEffortCeiling(candidate.model, request.ceiling)) continue;
			if (request.key === false) return { kind: "model", candidate, apiKey: undefined };
			const apiKey = await abortable(
				probeModelApiKey(this.#registry, candidate.model, this.#sessionId(), { signal }),
				signal,
			);
			if (signal?.aborted) return ABORTED;
			if (!apiKey) continue;
			return { kind: "model", candidate, apiKey };
		}
		if (!soonest) return NONE;
		return soonest.untilMs - Date.now() <= this.waitBoundMs()
			? { kind: "wait", cooling: soonest }
			: { kind: "blocked", cooling: soonest };
	}
}
