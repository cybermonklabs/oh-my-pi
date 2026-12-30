import { addModelCallGuard, type Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry, SelectorCooldownRecord } from "../config/model-registry";
import { formatModelStringWithRouting, servingRouteKey } from "../config/model-resolver";

const HOLD_PREFIX = "The route is cooling; no request goes to ";

/** Why the process's model-call guard held a request to a cooling route: the route, its end and its cause. */
export function modelCooldownHoldMessage(route: string, untilMs: number, cause: string | undefined): string {
	return `${HOLD_PREFIX}${route} until ${new Date(untilMs).toISOString()}${cause ? ` (${cause})` : ""}.`;
}

/**
 * Whether `message` (a failed reply) is a call this guard held: the route already cools, and the held send did not go
 * out. Earlier sends of the same call may have: a provider's own resend (its retry after a 429, say) reads the guard too.
 */
export function isModelCooldownHold(message: { errorMessage?: string }): boolean {
	return message.errorMessage?.startsWith(HOLD_PREFIX) === true;
}

interface InstalledGuard {
	holders: number;
	readonly remove: () => void;
}

const installed = new WeakMap<ModelRegistry, Map<object, InstalledGuard>>();

/**
 * Refuses, at the process's model-call checkpoint (`addModelCallGuard` in pi-ai), every request to a route
 * `registry` cools (`ModelRegistry.suppressSelector`, which the model router writes): the call ends with
 * {@link modelCooldownHoldMessage} and the held request is not sent, whichever caller makes it — a session's
 * run, its side requests and advisors, a task subagent, the role models' direct `completeSimple` calls. The
 * checkpoint runs before each send, a provider's own resends included, so a call can be held after it sent.
 * A walk-only cooldown (`SelectorCooldown.walkOnly`) refuses none: only the router's choices read it, and the
 * session that asks for the route's model still sends to it. The route is the model's `provider/id` with its
 * `@upstream`, and the request is held by its serving route (`servingRouteKey`: the API too), so a record a
 * transient failure left on one API of a model holds no request this guard sees on another API of it, which is
 * another route; a model-wide record (a usage limit, an account-policy denial, a content refusal) holds every
 * row of the name. `scope` is the session's model-call scope token; `recorded`, the cooldowns that session's own
 * transcript records, which hold its requests before the registry shares them (a session switch shares the target's
 * only at its commit). One guard per registry and scope; returns the release.
 */
export function installModelCooldownGuard(
	registry: ModelRegistry,
	scope: object,
	recorded?: () => Iterable<SelectorCooldownRecord>,
): () => void {
	let byScope = installed.get(registry);
	if (!byScope) {
		byScope = new Map();
		installed.set(registry, byScope);
	}
	let entry = byScope.get(scope);
	if (!entry) {
		const remove = addModelCallGuard(
			{
				refuse: (model: Model) => {
					const route = formatModelStringWithRouting(model);
					// The route of the model this request goes out as — the one the agent adopted, which is what the
					// checkpoint is handed — so a record of the model's other API holds nothing here.
					const cooling = registry.selectorSuppression(route, servingRouteKey(model), recorded?.());
					return cooling && !cooling.walkOnly
						? modelCooldownHoldMessage(route, cooling.untilMs, cooling.cause)
						: undefined;
				},
			},
			scope,
		);
		entry = { holders: 0, remove };
		byScope.set(scope, entry);
	}
	const guard = entry;
	guard.holders++;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (--guard.holders > 0) return;
		guard.remove();
		byScope.delete(scope);
	};
}
